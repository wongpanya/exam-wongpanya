const asyncHandler = require('express-async-handler');
const Exam = require('../models/examModel');
const ExamSession = require('../models/examSessionModel');
const ExamAttempt = require('../models/examAttemptModel');
const CheatingLog = require('../models/cheatingLogModel');
const User = require('../models/userModel');
const Category = require('../models/categoryModel');
const GradingResult = require('../models/gradingResultModel');
const GradingRun = require('../models/gradingRunModel');
const GradingReviewLog = require('../models/gradingReviewLogModel');
const { generateQRToken, parseQRToken, verifyQRToken } = require('../utils/qrToken');
const cheatTracker = require('../utils/cheatTracker');
const { getIO } = require('../config/socket');
const { prepareAttemptGrading } = require('../services/grading/gradingService');
const { wakeGradingWorker } = require('../services/grading/gradingWorker');
const { examCache, attemptsCache, cheatLogCache, historyCache } = require('../utils/cache');
const { getLatestSession, invalidateSessionCache } = require('../utils/sessionCache');

const QR_SECRET = process.env.QR_SECRET || process.env.JWT_SECRET || 'qr-secret-key';

const normalizeAnswer = (answer) => String(answer || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .sort()
    .join(',');

const shuffleArray = (values) => {
    const shuffled = [...values];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
};

const createChoiceOrder = (exam, shouldShuffle) => {
    if (!shouldShuffle) return [];

    return exam.questions
        .filter(question => Array.isArray(question.choices) && question.choices.length > 1)
        .map(question => ({
            questionId: question.questionId,
            choiceValues: shuffleArray(question.choices.map(choice => choice.value)),
        }));
};

const orderChoices = (choices, choiceValues) => {
    if (!choiceValues || choiceValues.length === 0) return choices;

    const choicesByValue = new Map(choices.map(choice => [choice.value, choice]));
    const orderedValues = new Set(choiceValues);
    return [
        ...choiceValues.map(value => choicesByValue.get(value)).filter(Boolean),
        ...choices.filter(choice => !orderedValues.has(choice.value)),
    ];
};

const answersMatch = (selectedAnswer, correctAnswer) => (
    normalizeAnswer(selectedAnswer) === normalizeAnswer(correctAnswer)
);

const safeEmit = (room, event, data) => {
    try {
        getIO().to(room).emit(event, data);
    } catch (e) {
        console.warn('Socket emit failed:', e.message);
    }
};

const normalizeFinalAnswers = (exam, answers) => {
    const answerMap = new Map();
    for (const answer of Array.isArray(answers) ? answers : []) {
        if (!answer || !answer.questionId) continue;
        answerMap.set(
            answer.questionId,
            answer.selectedAnswer !== undefined && answer.selectedAnswer !== null
                ? String(answer.selectedAnswer)
                : ''
        );
    }

    return (exam?.questions || []).map(question => ({
        questionId: question.questionId,
        selectedAnswer: answerMap.get(question.questionId) || '',
    }));
};

const finishExamSession = async (session, { requestedBy = null } = {}) => {
    if (!session) return session;

    // Re-fetch a live document: callers may pass a cached read-only snapshot.
    session = await ExamSession.findById(session._id);
    if (!session) return session;

    if (session.status !== 'ended') {
        session.status = 'ended';
        session.endedAt = Date.now();
        session.activeShortCode = null;
        session.previousShortCode = null;
        session.activeQrToken = null;
        await session.save();
        invalidateSessionCache(session.exam);
        historyCache.del('exam_history_' + session.exam);
        attemptsCache.del('attempts_' + session._id);
        cheatLogCache.del('cheat_logs_' + session._id);
    }

    cheatTracker.clearSession(session._id.toString());

    // Auto-finalize all attempts:
    // - In-progress attempts: change to 'submitted' + grade + compute score
    // - Suspended or submitted attempts that have never been prepared for grading (gradingStatus is missing or not-required with null score)
    const attemptsToProcess = await ExamAttempt.find({
        session: session._id,
        $or: [
            { status: 'in-progress' },
            {
                status: { $in: ['suspended', 'submitted'] },
                gradingStatus: { $in: [null, undefined] },
                score: null,
            },
        ]
    }).select('-answerHistory -choiceOrder -questionOrder');

    if (attemptsToProcess.length > 0) {
        const examData = await Exam.findById(session.exam).select('questions.questionId');
        let newlySubmittedCount = 0;
        // Process in small batches to cap peak RAM/CPU on the 0.25 vCPU / 512MB tier
        // instead of finalizing every attempt concurrently at session end.
        const FINALIZE_BATCH_SIZE = 5;
        for (let i = 0; i < attemptsToProcess.length; i += FINALIZE_BATCH_SIZE) {
            const batch = attemptsToProcess.slice(i, i + FINALIZE_BATCH_SIZE);
            await Promise.all(batch.map(async (attempt) => {
                try {
                    if (examData) {
                        attempt.answers = normalizeFinalAnswers(examData, attempt.answers);
                    }
                    if (attempt.status === 'in-progress') {
                        attempt.status = 'submitted';
                        newlySubmittedCount++;
                    }
                    // Retain 'suspended' status if attempt was suspended (do not change to 'submitted')
                    if (!attempt.submittedAt) {
                        attempt.submittedAt = Date.now();
                    }
                    await attempt.save();
                    await prepareAttemptGrading(attempt._id, {
                        requestedBy: requestedBy || session.createdBy,
                        trigger: 'automatic',
                    });
                } catch (err) {
                    console.error(`Failed to auto-finalize attempt ${attempt._id}:`, err.message);
                }
            }));
        }
        if (newlySubmittedCount > 0) {
            await ExamSession.findByIdAndUpdate(session._id, { $inc: { submittedCount: newlySubmittedCount } });
        }
        wakeGradingWorker();
    }

    safeEmit(`session:${session._id}`, 'session-ended', { automatic: Boolean(session.autoStopAt) });
    safeEmit(`teacher:${session._id}`, 'session-ended', { automatic: Boolean(session.autoStopAt) });
    return session;
};

/**
 * Check if a cheat detection type is enabled in session config.
 * If cheatConfig is missing, empty, or has ALL values false (legacy sessions),
 * treat all types as enabled (backward-compatible default).
 */
const isCheatTypeEnabled = (session, configKey) => {
    if (!configKey) return false;
    const config = session.cheatConfig;
    // No config at all → all enabled
    if (!config) return true;
    // If the specific key is explicitly true, it's enabled
    if (config[configKey] === true) return true;
    // If it's explicitly false, check if ALL keys are false (legacy default)
    // If so, treat as "no config set" → all enabled
    const allKeys = ['tabSwitch', 'windowBlur', 'copyPaste', 'rightClick', 'printScreen', 'devTools', 'forbiddenKeys'];
    const allFalse = allKeys.every(k => config[k] !== true);
    return allFalse; // If all are false (legacy), treat all as enabled
};

// @desc    Start an exam session
// @route   POST /api/exam-sessions/:examId/start
// @access  Private/Teacher
const startExam = asyncHandler(async (req, res) => {
    const exam = await Exam.findById(req.params.examId);

    if (!exam) {
        res.status(404);
        throw new Error('Exam not found');
    }

    if (exam.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    // Check for active session
    let session = await ExamSession.findOne({
        exam: exam._id,
        status: 'active',
    });

    if (session) {
        return res.json(session);
    }

    const {
        qrRotateInterval,
        qrRefreshEnabled,
        shuffleQuestions,
        shuffleChoices,
        cheatConfig,
        maxCheatEvents,
    } = req.body;

    // Default all cheat types to enabled if not provided
    const defaultCheatConfig = {
        tabSwitch: true,
        windowBlur: true,
        copyPaste: true,
        rightClick: true,
        printScreen: true,
        devTools: true,
        forbiddenKeys: true,
    };

    const startedAt = new Date();
    const autoStopAt = new Date(startedAt.getTime() + (exam.durationMin * 60 * 1000) + 30000);

    session = await ExamSession.create({
        exam: exam._id,
        createdBy: req.user._id,
        status: 'active',
        startedAt,
        autoStopAt,
        qrRotateInterval: qrRotateInterval || 10,
        qrRefreshEnabled,
        shuffleQuestions: shuffleQuestions || false,
        shuffleChoices: shuffleChoices || false,
        cheatConfig: cheatConfig && Object.keys(cheatConfig).length > 0 ? cheatConfig : defaultCheatConfig,
        maxCheatEvents: maxCheatEvents !== undefined ? maxCheatEvents : 1,
    });
    invalidateSessionCache(exam._id);
    historyCache.del('exam_history_' + exam._id);
    attemptsCache.del('attempts_' + session._id);
    cheatLogCache.del('cheat_logs_' + session._id);

    res.status(201).json(session);
});

// @desc    Stop an exam session
// @route   POST /api/exam-sessions/:examId/stop
// @access  Private/Teacher
const stopExam = asyncHandler(async (req, res) => {
    let session = await ExamSession.findOne({
        exam: req.params.examId,
        status: 'active',
    });

    if (!session) {
        session = await getLatestSession(req.params.examId);
    }

    if (!session) {
        res.status(404);
        throw new Error('No session found');
    }

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    session = await finishExamSession(session, { requestedBy: req.user._id });

    res.json(session);
});


// @desc    Get session status
// @route   GET /api/exam-sessions/:examId/status
// @access  Private (Teacher/Student)
const getSessionStatus = asyncHandler(async (req, res) => {
    let session = await getLatestSession(req.params.examId);

    if (!session) {
        return res.json({ status: 'idle' });
    }

    if (session.status === 'active' && session.autoStopAt && session.autoStopAt <= new Date()) {
        session = await finishExamSession(session);
    }

    // Only authorized teacher / superadmin can see active QR token and shortCode
    const isPrivileged = req.user.role === 'admin' || req.user.role === 'dev' || req.user.email === '66025694@up.ac.th';
    const isOwner = isPrivileged || (session.createdBy && session.createdBy.toString() === req.user._id.toString());

    if (req.user.role === 'student' || !isOwner) {
        const sessionObj = typeof session.toObject === 'function' ? session.toObject() : { ...session };
        delete sessionObj.activeQrToken;
        delete sessionObj.activeShortCode;
        delete sessionObj.previousShortCode;
        return res.json(sessionObj);
    }

    res.json(session);
});

// @desc    Get QR Token for joining
// @route   GET /api/exam-sessions/:examId/qr
// @access  Private/Teacher
const getQRToken = asyncHandler(async (req, res) => {
    let session = await ExamSession.findOne({
        exam: req.params.examId,
        status: 'active',
    });

    if (!session) {
        res.status(404);
        throw new Error('No active session');
    }

    const isPrivileged = req.user.role === 'admin' || req.user.role === 'dev' || req.user.email === '66025694@up.ac.th';
    if (!isPrivileged && session.createdBy && session.createdBy.toString() !== req.user._id.toString()) {
        res.status(403);
        throw new Error('Not authorized to access QR token for this session');
    }

    if (session.autoStopAt && session.autoStopAt <= new Date()) {
        session = await finishExamSession(session);
        res.status(400);
        throw new Error('Exam session has ended');
    }

    if (!session.qrRefreshEnabled && session.activeQrToken) {
        return res.json({ token: session.activeQrToken, shortCode: session.activeShortCode });
    }

    // Generate unique 6-digit short code
    let shortCode;
    let isUnique = false;
    let attempts = 0;
    while (!isUnique && attempts < 10) {
        shortCode = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digits
        const existing = await ExamSession.findOne({ activeShortCode: shortCode, status: 'active' });
        if (!existing) {
            isUnique = true;
        }
        attempts++;
    }

    // Update session: archive current code as previous code with 5 seconds grace period
    if (session.activeShortCode) {
        session.previousShortCode = session.activeShortCode;
        session.previousShortCodeExpiresAt = new Date(Date.now() + 5000);
    }

    session.activeShortCode = shortCode;
    const expirySeconds = session.qrRefreshEnabled
        ? session.qrRotateInterval + 5
        : Math.max(1, Math.ceil((session.autoStopAt.getTime() - Date.now()) / 1000));
    session.shortCodeExpiresAt = new Date(Date.now() + expirySeconds * 1000);

    const token = generateQRToken(req.params.examId, QR_SECRET, expirySeconds);
    session.activeQrToken = token;
    await session.save();

    res.json({ token, shortCode });
});

// @desc    Join an exam session
// @route   POST /api/exam-sessions/:examId/join
// @access  Private/Student
const joinExam = asyncHandler(async (req, res) => {
    const rawToken = req.body.qrToken || req.body.joinToken;

    if (!rawToken) {
        res.status(400);
        throw new Error('QR Token required');
    }

    let qrToken;
    try {
        qrToken = parseQRToken(rawToken);
    } catch (err) {
        res.status(400);
        throw new Error('Invalid QR Token format');
    }

    // Verify token
    const verification = verifyQRToken(qrToken, QR_SECRET);
    if (!verification.valid) {
        res.status(400);
        throw new Error(verification.error || 'Invalid or expired QR Token');
    }

    if (qrToken.examId !== req.params.examId) {
        res.status(400);
        throw new Error('QR Token does not match exam');
    }

    const session = await ExamSession.findOne({
        exam: qrToken.examId,
        status: 'active',
    });
    if (!session || session.status !== 'active') {
        res.status(400);
        throw new Error('Session is not active');
    }

    // Check Category enrollment restriction
    const exam = await Exam.findById(session.exam).populate('category');
    if (exam.category && exam.category.name !== 'ทั่วไป') {
        const category = await Category.findById(exam.category._id);
        if (category) {
            const isEnrolled = category.students.some(s => s.toString() === req.user._id.toString());
            if (!isEnrolled) {
                res.status(403);
                throw new Error('คุณไม่มีสิทธิ์เข้าทำข้อสอบวิชานี้ เนื่องจากยังไม่ได้เข้าร่วมรายวิชา กรุณาติดต่ออาจารย์ผู้สอน');
            }
        }
    }

    // Check existing attempt
    let attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    });

    if (attempt) {
        if (attempt.status === 'submitted') {
            res.status(400);
            throw new Error('You have already submitted this exam');
        }
        // If in-progress, resume
    } else {
        // Create new attempt
        // Calculate max score
        const exam = await Exam.findById(session.exam);
        const totalPoints = exam.questions.reduce((sum, q) => sum + (q.points || 1), 0);

        // Handle randomization
        let questionOrder = exam.questions.map(q => q.questionId);
        if (session.shuffleQuestions) questionOrder = shuffleArray(questionOrder);

        attempt = await ExamAttempt.create({
            exam: session.exam,
            session: session._id,
            student: req.user._id,
            totalPoints,
            questionOrder,
            choiceOrder: createChoiceOrder(exam, session.shuffleChoices),
            answers: [],
        });

        // Update student count
        await ExamSession.findByIdAndUpdate(session._id, { $inc: { studentCount: 1 } });
    }

    const studentInfo = await User.findById(req.user._id).select('firstName lastName email');
    safeEmit(`teacher:${session._id}`, 'student-joined', {
        _id: attempt._id,
        student: studentInfo,
        status: 'in-progress',
        score: null,
    });

    res.status(201).json({
        attemptId: attempt._id,
        message: 'Joined successfully'
    });
});

// @desc    Join an exam session using a 6-digit short code
// @route   POST /api/exam-sessions/join-by-code
// @access  Private/Student
const joinExamByCode = asyncHandler(async (req, res) => {
    const { shortCode } = req.body;

    if (!shortCode) {
        res.status(400);
        throw new Error('Short code is required');
    }

    // Clean code formatting (remove spaces)
    const cleanedCode = shortCode.replace(/\s+/g, '');

    // Find active session by short code (active or previous) and ensure it is not expired
    const session = await ExamSession.findOne({
        status: 'active',
        $or: [
            {
                activeShortCode: cleanedCode,
                shortCodeExpiresAt: { $gt: new Date() }
            },
            {
                previousShortCode: cleanedCode,
                previousShortCodeExpiresAt: { $gt: new Date() }
            }
        ]
    });

    if (!session) {
        res.status(400);
        throw new Error('รหัสเข้าสอบไม่ถูกต้อง หรือหมดอายุแล้ว');
    }

    // Check Category enrollment restriction
    const exam = await Exam.findById(session.exam).populate('category');
    if (exam.category && exam.category.name !== 'ทั่วไป') {
        const category = await Category.findById(exam.category._id);
        if (category) {
            const isEnrolled = category.students.some(s => s.toString() === req.user._id.toString());
            if (!isEnrolled) {
                res.status(403);
                throw new Error('คุณไม่มีสิทธิ์เข้าทำข้อสอบวิชานี้ เนื่องจากยังไม่ได้เข้าร่วมรายวิชา กรุณาติดต่ออาจารย์ผู้สอน');
            }
        }
    }

    // Check existing attempt
    let attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    });

    if (attempt) {
        if (attempt.status === 'submitted') {
            res.status(400);
            throw new Error('You have already submitted this exam');
        }
        // If in-progress, resume
    } else {
        // Create new attempt
        // Calculate max score
        const exam = await Exam.findById(session.exam);
        const totalPoints = exam.questions.reduce((sum, q) => sum + (q.points || 1), 0);

        // Handle randomization
        let questionOrder = exam.questions.map(q => q.questionId);
        if (session.shuffleQuestions) questionOrder = shuffleArray(questionOrder);

        attempt = await ExamAttempt.create({
            exam: session.exam,
            session: session._id,
            student: req.user._id,
            totalPoints,
            questionOrder,
            choiceOrder: createChoiceOrder(exam, session.shuffleChoices),
            answers: [],
        });

        // Update student count
        await ExamSession.findByIdAndUpdate(session._id, { $inc: { studentCount: 1 } });
    }

    const studentInfo = await User.findById(req.user._id).select('firstName lastName email');
    safeEmit(`teacher:${session._id}`, 'student-joined', {
        _id: attempt._id,
        student: studentInfo,
        status: 'in-progress',
        score: null,
    });

    res.status(201).json({
        attemptId: attempt._id,
        examId: session.exam, // Return examId so the student frontend knows where to navigate
        message: 'Joined successfully'
    });
});

// @desc    Get student attempt (questions & state)
// @route   GET /api/exam-sessions/:examId/attempt
// @access  Private/Student
const getAttempt = asyncHandler(async (req, res) => {
    // Should pass examId, find active session
    // Or if checking history, maybe verify status

    // Find latest session for this exam
    let session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    });

    if (!attempt) {
        res.status(404);
        throw new Error('Attempt not found');
    }

    if (session.status === 'ended' && attempt.status === 'in-progress') {
        session = await finishExamSession(session);
        const refreshed = await ExamAttempt.findById(attempt._id);
        if (refreshed) {
            attempt.status = refreshed.status;
            attempt.score = refreshed.score;
            attempt.finalScore = refreshed.finalScore;
            attempt.gradingStatus = refreshed.gradingStatus;
        }
    }

    // Only return questions if session is active or user submitted? 
    // Usually student needs questions to take exam.
    // If session ended, maybe show results?

    // Positive projection prevents answer keys, rubrics, ground truths, and provider settings leaking.
    const cacheKey = `exam_student_${session.exam}`;
    let exam = examCache.get(cacheKey);
    if (!exam) {
        exam = await Exam.findById(session.exam).select([
            'title',
            'description',
            'durationMin',
            'questions.questionId',
            'questions.type',
            'questions.prompt',
            'questions.choices',
            'questions.points',
        ].join(' ')).lean();

        if (exam) {
            examCache.set(cacheKey, exam, 120);
        }
    }

    if (!exam) {
        res.status(404);
        throw new Error('Exam not found');
    }

    // Reorder questions if randomized
    let questions = exam.questions;
    if (attempt.questionOrder && attempt.questionOrder.length > 0) {
        const qMap = new Map(exam.questions.map(q => [q.questionId, q]));
        questions = attempt.questionOrder.map(id => qMap.get(id)).filter(Boolean);
    }

    // Generate and persist a choice order for older attempts if needed.
    if (session.shuffleChoices && (!attempt.choiceOrder || attempt.choiceOrder.length === 0)) {
        attempt.choiceOrder = createChoiceOrder(exam, true);
        await attempt.save();
    }

    const choiceOrderMap = new Map(
        (attempt.choiceOrder || []).map(order => [order.questionId, order.choiceValues])
    );

    questions = questions.map(question => ({
        questionId: question.questionId,
        type: question.type,
        prompt: question.prompt,
        choices: orderChoices(question.choices || [], choiceOrderMap.get(question.questionId)),
        points: question.points,
    }));

    const safeAttempt = attempt.toObject();
    delete safeAttempt.objectiveScore;
    delete safeAttempt.aiScore;
    delete safeAttempt.teacherScore;
    if (['pending', 'processing', 'needs-review', 'failed'].includes(attempt.gradingStatus)) {
        safeAttempt.score = null;
        safeAttempt.finalScore = null;
    }

    res.json({
        attempt: safeAttempt,
        exam: {
            title: exam.title,
            description: exam.description,
            durationMin: exam.durationMin,
            questions
        },
        session: {
            _id: session._id,
            startedAt: session.startedAt,
            status: session.status,
        },
        sessionStatus: session.status,
    });
});

// @desc    Auto-save answers
// @route   POST /api/exam-sessions/:examId/auto-save
// @access  Private/Student
const autoSave = asyncHandler(async (req, res) => {
    const { answers } = req.body; // Array of { questionId, answer }

    const session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    }).select('-answerHistory -choiceOrder -questionOrder');

    if (!attempt) {
        res.status(404);
        throw new Error('Attempt not found');
    }

    if (attempt.status === 'submitted') {
        res.status(400);
        throw new Error('Exam already submitted');
    }

    if (attempt.status === 'suspended') {
        res.status(403);
        throw new Error('Cannot save: Exam attempt is suspended');
    }

    if (session.status === 'ended') {
        res.status(400);
        throw new Error('Exam session has ended');
    }

    // Update answers
    // Merge logic: update existing answer or push new
    // We can just replace the array if we send full state, or merge carefully
    // Assuming frontend sends full state of answered questions
    attempt.answers = answers;
    await attempt.save();

    res.json({ message: 'Saved', saved: true, status: attempt.status });
});

// @desc    Submit exam
// @route   POST /api/exam-sessions/:examId/submit
// @access  Private/Student
const submitExam = asyncHandler(async (req, res) => {
    const { answers } = req.body;

    const session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    if (session.status === 'ended') {
        res.status(400);
        throw new Error('Exam session has ended');
    }

    const graceMs = 60 * 1000; // 60-second grace window for auto-submit network delay
    if (session.autoStopAt && (new Date(session.autoStopAt).getTime() + graceMs < Date.now())) {
        res.status(400);
        throw new Error('Exam submission deadline has passed');
    }

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    }).select('-answerHistory -choiceOrder -questionOrder');

    if (!attempt) {
        res.status(404);
        throw new Error('Attempt not found');
    }

    if (attempt.status === 'submitted') {
        const scoreIsFinal = !['pending', 'processing', 'needs-review', 'failed'].includes(attempt.gradingStatus);
        return res.json({
            message: 'Submitted successfully',
            score: scoreIsFinal ? attempt.finalScore : null,
            totalPoints: attempt.totalPoints,
            percentage: scoreIsFinal && attempt.totalPoints > 0
                ? Math.round((attempt.finalScore / attempt.totalPoints) * 100)
                : null,
            gradingStatus: attempt.gradingStatus,
            needsHumanReview: attempt.gradingStatus === 'needs-review',
        });
    }

    if (attempt.status === 'suspended') {
        res.status(403);
        throw new Error('Cannot submit: Exam attempt is suspended');
    }

    const examData = await Exam.findById(session.exam).select('questions.questionId');

    // Save one canonical entry per question, including an empty essay answer.
    attempt.answers = normalizeFinalAnswers(examData, answers);
    attempt.status = 'submitted';
    attempt.submittedAt = Date.now();
    await attempt.save();

    // This only persists pending work and exact scores; provider calls happen in the worker.
    await prepareAttemptGrading(attempt._id, {
        requestedBy: req.user._id,
        trigger: 'automatic',
    });
    wakeGradingWorker();
    const gradedAttempt = await ExamAttempt.findById(attempt._id)
        .select('score finalScore totalPoints gradingStatus')
        .lean();

    // Update session stats
    await ExamSession.findByIdAndUpdate(session._id, { $inc: { submittedCount: 1 } });
    attemptsCache.del('attempts_' + session._id);
    historyCache.del('student_history_' + req.user._id);

    safeEmit(`teacher:${session._id}`, 'student-submitted', {
        studentId: req.user._id.toString(),
        score: gradedAttempt.score,
        gradingStatus: gradedAttempt.gradingStatus,
    });

    const scoreIsFinal = !['pending', 'processing', 'needs-review', 'failed'].includes(gradedAttempt.gradingStatus);
    res.json({
        message: 'Submitted successfully',
        score: scoreIsFinal ? gradedAttempt.finalScore : null,
        totalPoints: gradedAttempt.totalPoints,
        percentage: scoreIsFinal && gradedAttempt.totalPoints > 0
            ? Math.round((gradedAttempt.finalScore / gradedAttempt.totalPoints) * 100)
            : null,
        gradingStatus: gradedAttempt.gradingStatus,
        needsHumanReview: gradedAttempt.gradingStatus === 'needs-review',
    });
});

// @desc    Log cheat event
// @route   POST /api/exam-sessions/:examId/cheat-log
// @access  Private/Student
const logCheatEvent = asyncHandler(async (req, res) => {
    const { eventType, detail } = req.body;

    const session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    // Optionally check if attempt exists (result unused; fetch only the id)
    await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id, // Assuming protected route implies user
    }).select('_id').lean();

    const log = await CheatingLog.create({
        exam: session.exam,
        session: session._id,
        student: req.user._id,
        eventType,
        detail,
        timestamp: Date.now(),
    });

    // Check for Auto-Suspend using in-memory tracker
    let suspendStatus = null;

    const configKeyMap = {
        'tab_switch': 'tabSwitch',
        'blur': 'windowBlur',
        'copy': 'copyPaste',
        'cut': 'copyPaste',
        'paste': 'copyPaste',
        'right_click': 'rightClick',
        'print_screen': 'printScreen',
        'devtools': 'devTools',
        'forbidden_key': 'forbiddenKeys',
        'fullscreen_exit': 'windowBlur',
        'split_screen': 'windowBlur',
    };

    const isImmediateSuspend = eventType === 'fullscreen_exit' || eventType === 'split_screen';
    let shouldSuspend = isImmediateSuspend;

    if (!isImmediateSuspend) {
        const configKey = configKeyMap[eventType];
        if (isCheatTypeEnabled(session, configKey)) {
            const currentViolationCount = await cheatTracker.increment(
                session._id.toString(),
                req.user._id.toString()
            );

            const limit = (session.maxCheatEvents === undefined || session.maxCheatEvents === null) ? 1 : session.maxCheatEvents;

            if (limit > 0 && currentViolationCount >= limit) {
                shouldSuspend = true;
            }
        }
    }

    if (shouldSuspend) {
        const updatedAttempt = await ExamAttempt.findOneAndUpdate(
            { session: session._id, student: req.user._id, status: { $nin: ['submitted', 'suspended'] } },
            { status: 'suspended', $inc: { suspendCount: 1 } },
            { new: true }
        ).select('suspendCount').lean();
        if (updatedAttempt) {
            suspendStatus = 'suspended';
            safeEmit(`session:${session._id}`, 'student-suspended', {
                studentId: req.user._id.toString(),
                suspendCount: updatedAttempt.suspendCount
            });
            safeEmit(`teacher:${session._id}`, 'student-suspended', {
                studentId: req.user._id.toString(),
                suspendCount: updatedAttempt.suspendCount
            });
        } else {
            const existingAttempt = await ExamAttempt.findOne(
                { session: session._id, student: req.user._id },
                'status'
            ).lean();
            if (existingAttempt && existingAttempt.status === 'suspended') {
                suspendStatus = 'suspended';
            }
        }
    }

    const studentInfo = await User.findById(req.user._id).select('firstName lastName email');
    safeEmit(`teacher:${session._id}`, 'cheat-event', {
        student: studentInfo,
        eventType,
        detail,
        suspendStatus,
    });

    cheatLogCache.del('cheat_logs_' + session._id);
    res.status(201).json({ ...log.toObject(), suspendStatus });
});

// @desc    Get cheat logs for teacher
// @route   GET /api/exam-sessions/:examId/cheat-logs
// @access  Private/Teacher
const getCheatLogs = asyncHandler(async (req, res) => {
    // Support ?sessionId=...
    let session;
    if (req.query.sessionId) {
        session = await ExamSession.findById(req.query.sessionId);
    } else {
        session = await getLatestSession(req.params.examId);
    }

    if (!session) {
        res.status(404);
        throw new Error('No session found');
    }

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    const cacheKey = `cheat_logs_${session._id}`;
    const cached = cheatLogCache.get(cacheKey);
    if (cached) return res.json(cached);

    // Get logs + summaries in parallel (independent queries; saves ~2 DB round-trips)
    const [logs, summary, byStudent] = await Promise.all([
        CheatingLog.find({ session: session._id })
            .populate('student', 'firstName lastName email')
            .sort({ timestamp: -1 })
            .lean(),
        CheatingLog.aggregate([
            { $match: { session: session._id } },
            { $group: { _id: '$eventType', count: { $sum: 1 } } }
        ]),
        CheatingLog.aggregate([
            { $match: { session: session._id } },
            {
                $group: {
                    _id: '$student',
                    totalCount: { $sum: 1 },
                    count: {
                        $sum: { $cond: [{ $eq: ['$isResolved', true] }, 0, 1] }
                    }
                }
            },
            { $sort: { count: -1 } },
            { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'studentInfo' } },
            { $unwind: '$studentInfo' },
            {
                $project: {
                    count: 1,
                    totalCount: 1,
                    'studentInfo.firstName': 1,
                    'studentInfo.lastName': 1,
                    'studentInfo.email': 1
                }
            },
        ]),
    ]);

    // Check suspension status and score for students in the list
    const studentIds = byStudent.map(s => s._id);
    const attempts = await ExamAttempt.find({
        session: session._id,
        student: { $in: studentIds }
    })
        .select('student status suspendCount score totalPoints startedAt submittedAt')
        .lean();

    // Merge status, score, and suspendCount into byStudent
    const byStudentWithStatus = byStudent.map(s => {
        const attempt = attempts.find(a => a.student.toString() === s._id.toString());
        return {
            ...s,
            status: attempt ? attempt.status : 'unknown',
            suspendCount: attempt?.suspendCount || 0,
            attemptId: attempt ? attempt._id : null,
            score: attempt ? attempt.score : 0,
            totalPoints: attempt ? attempt.totalPoints : 0,
            startedAt: attempt ? attempt.startedAt : null,
            submittedAt: attempt ? attempt.submittedAt : null,
        };
    });

    const responsePayload = {
        logs,
        summary,
        byStudent: byStudentWithStatus,
        totalEvents: logs.length,
        sessionStatus: session.status,
        session: session._id,
        maxCheatEvents: session.maxCheatEvents !== undefined && session.maxCheatEvents !== null ? session.maxCheatEvents : 1,
        cheatConfig: session.cheatConfig,
    };
    cheatLogCache.set(cacheKey, responsePayload, session.status === 'ended' ? 60 : 8);
    res.json(responsePayload);
});

// @desc    Get student cheat logs
// @route   GET /api/exam-sessions/:examId/students/:studentId/logs
// @access  Private/Teacher
const getStudentCheatLogs = asyncHandler(async (req, res) => {
    // Support ?sessionId=...
    let session;
    if (req.query.sessionId) {
        session = await ExamSession.findById(req.query.sessionId);
    } else {
        session = await getLatestSession(req.params.examId);
    }

    if (!session) {
        res.status(404);
        throw new Error('No session found');
    }

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    const logs = await CheatingLog.find({
        session: session._id,
        student: req.params.studentId
    }).sort({ timestamp: -1 });

    const unresolvedCount = await CheatingLog.countDocuments({
        session: session._id,
        student: req.params.studentId,
        isResolved: { $ne: true }
    });

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.params.studentId
    })
        .populate('student', 'firstName lastName email photo')
        .populate({
            path: 'exam',
            select: 'title questions'
        });

    if (!attempt) {
        return res.status(404).json({ message: 'No attempt found' });
    }

    const answerGradingResults = await GradingResult.find({ attempt: attempt._id })
        .select('questionId status aiScore teacherScore finalScore maxScore needsHumanReview');

    res.json({
        attemptId: attempt._id,
        student: attempt.student,
        status: attempt.status,
        suspendCount: attempt.suspendCount || 0,
        score: attempt.score,
        totalPoints: attempt.totalPoints,
        answers: attempt.answers,
        exam: attempt.exam,
        gradingResults: answerGradingResults,
        startedAt: attempt.startedAt,
        submittedAt: attempt.submittedAt,
        logs,
        unresolvedCount,
        maxCheatEvents: session.maxCheatEvents !== undefined && session.maxCheatEvents !== null ? session.maxCheatEvents : 1,
        cheatConfig: session.cheatConfig,
    });
});

// @desc    Toggle student suspension
// @route   POST /api/exam-sessions/:examId/students/:studentId/suspend
// @access  Private/Teacher
const toggleStudentSuspension = asyncHandler(async (req, res) => {
    const { suspend } = req.body; // true = suspend, false = unsuspend

    // Support specific session? Usually active session
    // For now find latest
    const session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('No session found');
    }

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.params.studentId
    });

    if (!attempt) {
        res.status(404);
        throw new Error('Attempt not found');
    }

    if (suspend && attempt.status === 'submitted') {
        res.status(400);
        throw new Error('ไม่สามารถระงับการสอบของนักเรียนที่ส่งข้อสอบแล้วได้');
    }

    if (suspend && attempt.status !== 'submitted' && attempt.status !== 'suspended') {
        attempt.status = 'suspended';
        attempt.suspendCount = (attempt.suspendCount || 0) + 1;
    } else if (!suspend && attempt.status === 'suspended') {
        attempt.status = 'in-progress';

        // Reset in-memory cheat counter
        cheatTracker.reset(session._id.toString(), req.params.studentId);

        // Mark all existing cheat logs as resolved so they don't count towards the next suspension
        await CheatingLog.updateMany(
            { session: session._id, student: req.params.studentId },
            { $set: { isResolved: true } }
        );
        
        safeEmit(`session:${session._id}`, 'student-unsuspended', { studentId: req.params.studentId });
        safeEmit(`teacher:${session._id}`, 'student-unsuspended', { studentId: req.params.studentId });
    }

    if (suspend && attempt.status === 'suspended') {
        safeEmit(`session:${session._id}`, 'student-suspended', { studentId: req.params.studentId, suspendCount: attempt.suspendCount });
        safeEmit(`teacher:${session._id}`, 'student-suspended', { studentId: req.params.studentId, suspendCount: attempt.suspendCount });
    }

    await attempt.save();
    attemptsCache.del('attempts_' + session._id);
    cheatLogCache.del('cheat_logs_' + session._id);

    res.json({
        success: true,
        status: attempt.status,
        message: suspend ? 'Student suspended' : 'Student unsuspended'
    });
});

// @desc    Get exam history
// @route   GET /api/exam-sessions/:examId/history
// @access  Private/Teacher
const getExamHistory = asyncHandler(async (req, res) => {
    const exam = await Exam.findById(req.params.examId).select('createdBy');
    if (!exam) {
        res.status(404);
        throw new Error('Exam not found');
    }
    const isPrivileged = req.user.role === 'admin' || req.user.role === 'dev' || req.user.email === '66025694@up.ac.th';
    if (!isPrivileged && exam.createdBy.toString() !== req.user._id.toString()) {
        res.status(403);
        throw new Error('Not authorized to view history for this exam');
    }

    const cacheKey = `exam_history_${req.params.examId}`;
    const cached = historyCache.get(cacheKey);
    if (cached) return res.json(cached);

    const sessions = await ExamSession.find({ exam: req.params.examId }).sort({ startedAt: -1 }).lean();
    if (!sessions.length) return res.json([]);
    
    const sessionIds = sessions.map(s => s._id);

    // Batch queries instead of N+1
    const [attemptStats, cheatStats] = await Promise.all([
        ExamAttempt.aggregate([
            { $match: { session: { $in: sessionIds } } },
            { $group: {
                _id: '$session',
                total: { $sum: 1 },
                submitted: { $sum: { $cond: [{ $eq: ['$status', 'submitted'] }, 1, 0] } },
                totalScore: { $sum: { $cond: [{ $eq: ['$status', 'submitted'] }, { $ifNull: ['$score', 0] }, 0] } },
                maxPoints: { $first: '$totalPoints' },
            }},
        ]),
        CheatingLog.aggregate([
            { $match: { session: { $in: sessionIds } } },
            { $group: { _id: '$session', count: { $sum: 1 } } },
        ]),
    ]);

    const attemptMap = new Map(attemptStats.map(a => [a._id.toString(), a]));
    const cheatMap = new Map(cheatStats.map(c => [c._id.toString(), c.count]));

    const sessionsWithStats = sessions.map(session => {
        const stats = attemptMap.get(session._id.toString()) || { total: 0, submitted: 0, totalScore: 0, maxPoints: 0 };
        const avgScore = stats.submitted > 0 ? (stats.totalScore / stats.submitted).toFixed(1) : 0;
        const avgPercent = stats.maxPoints > 0 ? ((avgScore / stats.maxPoints) * 100).toFixed(0) : 0;
        const cleanSession = { ...session };
        delete cleanSession.activeQrToken;
        delete cleanSession.activeShortCode;
        delete cleanSession.previousShortCode;
        return {
            ...cleanSession,
            studentCount: stats.total,
            submittedCount: stats.submitted,
            avgScore: avgPercent,
            cheatEvents: cheatMap.get(session._id.toString()) || 0,
        };
    });

    historyCache.set(cacheKey, sessionsWithStats, 60);
    res.json(sessionsWithStats);
});

// @desc    Get session attempts
// @route   GET /api/exam-sessions/:examId/attempts
// @access  Private/Teacher
const getSessionAttempts = asyncHandler(async (req, res) => {
    let session;
    if (req.query.sessionId) {
        session = await ExamSession.findById(req.query.sessionId);
    } else {
        session = await ExamSession.findOne({
            exam: req.params.examId,
            status: 'active'
        });
        if (!session) {
            session = await getLatestSession(req.params.examId);
        }
    }

    if (!session) return res.json([]);

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized to view this session');
    }

    // Auto-finalize any remaining in-progress attempts if session is active and time expired, or if ended with in-progress attempts
    const examData = await Exam.findById(session.exam);
    const durationMs = (examData?.durationMin || 0) * 60 * 1000;
    const isTimeExpired = session.startedAt && (Date.now() >= new Date(session.startedAt).getTime() + durationMs);
    const isAutoStopExpired = session.autoStopAt && (new Date(session.autoStopAt) <= new Date());

    if (session.status === 'active' && (isAutoStopExpired || isTimeExpired)) {
        session = await finishExamSession(session, { requestedBy: req.user._id });
    } else if (session.status === 'ended') {
        const hasUnfinalized = await ExamAttempt.exists({ session: session._id, status: 'in-progress' });
        if (hasUnfinalized) {
            session = await finishExamSession(session, { requestedBy: req.user._id });
        }
    }

    const cacheKey = `attempts_${session._id}`;
    const cached = attemptsCache.get(cacheKey);
    if (cached) return res.json(cached);

    const attempts = await ExamAttempt.find({ session: session._id })
        .select('-answerHistory -choiceOrder -questionOrder')
        .populate('student', 'firstName lastName email studentId')
        .lean();

    const gradingResults = await GradingResult.find({
        attempt: { $in: attempts.map(attempt => attempt._id) },
    }).select('attempt questionId status aiScore teacherScore finalScore maxScore needsHumanReview provider model').lean();
    const resultsByAttempt = new Map();
    gradingResults.forEach((result) => {
        const key = result.attempt.toString();
        if (!resultsByAttempt.has(key)) resultsByAttempt.set(key, []);
        resultsByAttempt.get(key).push(result);
    });

    const responsePayload = attempts.map(attempt => ({
        ...attempt,
        gradingResults: resultsByAttempt.get(attempt._id.toString()) || [],
    }));
    attemptsCache.set(cacheKey, responsePayload, session.status === 'ended' ? 60 : 8);
    res.json(responsePayload);
});

// @desc    Get my attempt status (polling)
// @route   GET /api/exam-sessions/:examId/my-status
// @access  Private/Student
const getMyAttemptStatus = asyncHandler(async (req, res) => {
    // Find active or latest session
    let session = await getLatestSession(req.params.examId);

    if (!session) {
        return res.json({ status: 'unknown' });
    }

    if (session.status === 'active' && session.autoStopAt && session.autoStopAt <= new Date()) {
        session = await finishExamSession(session);
    }

    const attempt = await ExamAttempt.findOne({
        session: session._id,
        student: req.user._id,
    }, 'status gradingStatus score finalScore totalPoints');

    if (!attempt) {
        return res.json({ status: 'not-started' });
    }

    const scoreIsFinal = !['pending', 'processing', 'needs-review', 'failed'].includes(attempt.gradingStatus);
    const effectiveScore = scoreIsFinal ? (attempt.finalScore ?? attempt.score) : null;
    const percentage = scoreIsFinal && attempt.totalPoints > 0 && effectiveScore !== null
        ? Math.round((effectiveScore / attempt.totalPoints) * 100)
        : null;

    res.json({
        status: attempt.status,
        gradingStatus: attempt.gradingStatus,
        sessionStatus: session.status,
        score: effectiveScore,
        totalPoints: attempt.totalPoints,
        percentage,
        needsHumanReview: attempt.gradingStatus === 'needs-review',
    });
});

// @desc    Delete an exam session and all related data
// @route   DELETE /api/exam-sessions/:sessionId
// @access  Private/Teacher
const deleteSession = asyncHandler(async (req, res) => {
    const session = await ExamSession.findById(req.params.sessionId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    if (session.createdBy.toString() !== req.user._id.toString() && req.user.email !== '66025694@up.ac.th') {
        res.status(403);
        throw new Error('Not authorized');
    }

    // Clear in-memory cheat tracker
    cheatTracker.clearSession(session._id.toString());

    const attemptIds = await ExamAttempt.find({ session: session._id }).distinct('_id');
    const gradingResultIds = await GradingResult.find({ attempt: { $in: attemptIds } }).distinct('_id');
    await GradingReviewLog.deleteMany({ gradingResult: { $in: gradingResultIds } });
    await GradingRun.deleteMany({ attempt: { $in: attemptIds } });
    await GradingResult.deleteMany({ attempt: { $in: attemptIds } });

    // Delete attempts
    await ExamAttempt.deleteMany({ session: session._id });

    // Delete cheat logs
    await CheatingLog.deleteMany({ session: session._id });

    // Delete session
    await session.deleteOne();
    invalidateSessionCache(session.exam);

    res.json({ message: 'Session deleted successfully' });
});

// @desc    Log cheat events in batch
// @route   POST /api/exam-sessions/:examId/cheat-log-batch
// @access  Private/Student
const logCheatEventBatch = asyncHandler(async (req, res) => {
    const { events } = req.body; // Array of { eventType, detail }

    if (!events || !Array.isArray(events) || events.length === 0) {
        return res.status(400).json({ message: 'No events provided' });
    }

    // Cap batch size to prevent abuse
    const batch = events.slice(0, 50);

    const session = await getLatestSession(req.params.examId);

    if (!session) {
        res.status(404);
        throw new Error('Session not found');
    }

    // Build documents for insertMany
    const docs = batch.map(e => ({
        exam: session.exam,
        session: session._id,
        student: req.user._id,
        eventType: e.eventType,
        detail: e.detail || '',
        timestamp: Date.now(),
    }));

    await CheatingLog.insertMany(docs);

    // Update in-memory violation counter
    const configKeyMap = {
        'tab_switch': 'tabSwitch',
        'blur': 'windowBlur',
        'copy': 'copyPaste',
        'cut': 'copyPaste',
        'paste': 'copyPaste',
        'right_click': 'rightClick',
        'print_screen': 'printScreen',
        'devtools': 'devTools',
        'forbidden_key': 'forbiddenKeys',
        'fullscreen_exit': 'windowBlur',
        'split_screen': 'windowBlur'
    };

    // Check for immediate suspension events (PC Fullscreen exit or mobile split screen)
    const hasImmediateSuspendEvent = batch.some(e => e.eventType === 'fullscreen_exit' || e.eventType === 'split_screen');

    // Count events that are violations
    const violationEvents = batch.filter(e => {
        const configKey = configKeyMap[e.eventType];
        return isCheatTypeEnabled(session, configKey);
    });
    let suspendStatus = null;
    let shouldSuspend = hasImmediateSuspendEvent;

    if (violationEvents.length > 0) {
        const currentCount = await cheatTracker.increment(
            session._id.toString(),
            req.user._id.toString(),
            violationEvents.length
        );

        const limit = (session.maxCheatEvents === undefined || session.maxCheatEvents === null) ? 1 : session.maxCheatEvents;

        if (limit > 0 && currentCount >= limit) {
            shouldSuspend = true;
        }
    }

    if (shouldSuspend) {
        const updatedAttempt = await ExamAttempt.findOneAndUpdate(
            { session: session._id, student: req.user._id, status: { $nin: ['submitted', 'suspended'] } },
            { status: 'suspended', $inc: { suspendCount: 1 } },
            { new: true }
        ).select('suspendCount').lean();
        if (updatedAttempt) {
            suspendStatus = 'suspended';
            safeEmit(`session:${session._id}`, 'student-suspended', {
                studentId: req.user._id.toString(),
                suspendCount: updatedAttempt.suspendCount
            });
            safeEmit(`teacher:${session._id}`, 'student-suspended', {
                studentId: req.user._id.toString(),
                suspendCount: updatedAttempt.suspendCount
            });
        } else {
            const existingAttempt = await ExamAttempt.findOne(
                { session: session._id, student: req.user._id },
                'status'
            ).lean();
            if (existingAttempt && existingAttempt.status === 'suspended') {
                suspendStatus = 'suspended';
            }
        }
    }

    // Always notify teacher in real-time
    const studentInfo = await User.findById(req.user._id).select('firstName lastName email');
    const primaryEvent = batch.find(e => e.eventType === 'fullscreen_exit' || e.eventType === 'split_screen') || batch[batch.length - 1];

    safeEmit(`teacher:${session._id}`, 'cheat-event', {
        student: studentInfo,
        eventType: primaryEvent.eventType,
        detail: primaryEvent.detail,
        suspendStatus,
    });

    cheatLogCache.del('cheat_logs_' + session._id);
    res.status(201).json({ inserted: docs.length, suspendStatus });
});

// Sessions also close while no teacher page is open.  The database query makes
// this recover after a server restart without relying on an in-memory timeout.
setInterval(() => {
    ExamSession.find({ status: 'active', autoStopAt: { $lte: new Date() } })
        .then(sessions => Promise.all(sessions.map(finishExamSession)))
        .catch(error => console.error('Automatic exam session close failed:', error.message));
}, 30000).unref();

module.exports = {
    startExam,
    stopExam,
    getSessionStatus,
    getQRToken,
    joinExam,
    joinExamByCode,
    getAttempt,
    autoSave,
    submitExam,
    logCheatEvent,
    logCheatEventBatch,
    getCheatLogs,
    getStudentCheatLogs,
    toggleStudentSuspension,
    getExamHistory,
    getSessionAttempts,
    getMyAttemptStatus,
    deleteSession,
};
