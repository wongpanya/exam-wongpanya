const test = require('node:test');
const assert = require('node:assert/strict');
const ExamAttempt = require('../src/models/examAttemptModel');
const Exam = require('../src/models/examModel');
const GradingResult = require('../src/models/gradingResultModel');
const {
    isManualQuestion,
    isScoreFinal,
    recalculateAttemptScores,
} = require('../src/services/grading/attemptScoreService');
const { buildManualInsertDoc } = require('../src/services/grading/gradingService');
const { questionSchema } = require('../src/schemas/examSchemas');
const { manualScoreSchema } = require('../src/schemas/gradingSchemas');

const radio = { questionId: 'q1', type: 'radio', correctAnswer: 'a', points: 2, gradingMode: 'exact' };
const manualQ = { questionId: 'q2', type: 'text', points: 5, gradingMode: 'manual' };

// Runs recalculateAttemptScores against in-memory stubs instead of MongoDB.
const recalc = async ({ questions, answers, results }) => {
    const attempt = { _id: 'att1', exam: 'exam1', answers, save: async () => attempt };
    const originals = {
        attemptFind: ExamAttempt.findById,
        examFind: Exam.findById,
        resultFind: GradingResult.find,
    };
    ExamAttempt.findById = async () => attempt;
    Exam.findById = async () => ({ questions });
    GradingResult.find = async () => results;
    try {
        await recalculateAttemptScores('att1');
    } finally {
        ExamAttempt.findById = originals.attemptFind;
        Exam.findById = originals.examFind;
        GradingResult.find = originals.resultFind;
    }
    return attempt;
};

const answers = [
    { questionId: 'q1', selectedAnswer: 'a' },
    { questionId: 'q2', selectedAnswer: 'long essay answer' },
];

test('isManualQuestion matches only text questions in manual mode', () => {
    assert.equal(isManualQuestion(manualQ), true);
    assert.equal(isManualQuestion({ type: 'text', gradingMode: 'ai' }), false);
    assert.equal(isManualQuestion({ type: 'radio', gradingMode: 'manual' }), false);
});

test('unscored manual answer keeps the attempt awaiting the teacher with no final score', async () => {
    const attempt = await recalc({
        questions: [radio, manualQ],
        answers,
        results: [{ questionId: 'q2', gradingMode: 'manual', status: 'pending', finalScore: null, teacherScore: null }],
    });
    assert.equal(attempt.gradingStatus, 'awaiting-teacher');
    assert.equal(attempt.objectiveScore, 2);
    assert.equal(attempt.finalScore, null);
    assert.equal(isScoreFinal(attempt.gradingStatus), false);
});

test('teacher score is added to the objective score and completes the attempt', async () => {
    const attempt = await recalc({
        questions: [radio, manualQ],
        answers,
        results: [{ questionId: 'q2', gradingMode: 'manual', status: 'reviewed', finalScore: 3.5, teacherScore: 3.5 }],
    });
    assert.equal(attempt.gradingStatus, 'completed');
    assert.equal(attempt.finalScore, 5.5);
    assert.equal(attempt.score, 5.5);
    assert.equal(attempt.teacherScore, 5.5);
    assert.equal(attempt.aiScore, null, 'no AI question, so no AI score');
    assert.equal(isScoreFinal(attempt.gradingStatus), true);
});

test('a manual score of zero is a real score, not a missing one', async () => {
    const attempt = await recalc({
        questions: [manualQ],
        answers,
        results: [{ questionId: 'q2', gradingMode: 'manual', status: 'reviewed', finalScore: 0, teacherScore: 0 }],
    });
    assert.equal(attempt.gradingStatus, 'completed');
    assert.equal(attempt.finalScore, 0);
});

test('AI pending outranks awaiting-teacher while the AI queue is still running', async () => {
    const aiQ = { questionId: 'q3', type: 'text', points: 4, gradingMode: 'ai' };
    const attempt = await recalc({
        questions: [aiQ, manualQ],
        answers,
        results: [
            { questionId: 'q3', gradingMode: 'ai', status: 'pending', finalScore: null, aiScore: null },
            { questionId: 'q2', gradingMode: 'manual', status: 'pending', finalScore: null },
        ],
    });
    assert.equal(attempt.gradingStatus, 'pending');
});

test('exam question schema accepts a manual essay without answer key or rubric', () => {
    const parsed = questionSchema.safeParse({ type: 'text', prompt: 'Explain X', points: 5, gradingMode: 'manual' });
    assert.equal(parsed.success, true);
});

test('exam question schema rejects manual grading on a choice question', () => {
    const parsed = questionSchema.safeParse({
        type: 'radio',
        prompt: 'Pick',
        points: 1,
        correctAnswer: 'a',
        choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
        gradingMode: 'manual',
    });
    assert.equal(parsed.success, false);
});

test('exact text questions still require a correct answer', () => {
    const parsed = questionSchema.safeParse({ type: 'text', prompt: 'Name X', points: 1, gradingMode: 'exact' });
    assert.equal(parsed.success, false);
});

test('manual score schema bounds the score and rejects unknown fields', () => {
    assert.equal(manualScoreSchema.safeParse({ score: 2.5 }).success, true);
    assert.equal(manualScoreSchema.safeParse({ score: -1 }).success, false);
    assert.equal(manualScoreSchema.safeParse({ score: 'x' }).success, false);
    assert.equal(manualScoreSchema.safeParse({ score: 1, finalScore: 9 }).success, false);
});

const insertDoc = selectedAnswer => buildManualInsertDoc({
    attempt: { _id: 'att1' },
    exam: { _id: 'exam1', createdBy: 'teacher1' },
    question: { questionId: 'q2', prompt: 'Explain', points: 5 },
    answer: selectedAnswer === undefined ? undefined : { questionId: 'q2', selectedAnswer },
    requestedBy: 'student1',
    trigger: 'automatic',
});

test('answered manual question is queued for the teacher with no score', () => {
    const doc = insertDoc('my essay');
    assert.equal(doc.status, 'pending');
    assert.equal(doc.gradingMode, 'manual');
    assert.equal(doc.finalScore, undefined);
    assert.equal(doc.requestSnapshot.studentAnswer, 'my essay');
});

test('blank, whitespace-only and missing manual answers are auto-scored 0', () => {
    for (const answer of ['', '   \n ', undefined]) {
        const doc = insertDoc(answer);
        assert.equal(doc.status, 'completed');
        assert.equal(doc.finalScore, 0);
        assert.equal(doc.teacherScore, undefined, 'auto zero is not a teacher score');
        assert.equal(doc.rulesDecisions[0].rule, 'blank-answer-auto-zero');
        // A teacher-edit later is still valid: it only needs gradingMode manual.
        assert.equal(doc.gradingMode, 'manual');
    }
});

test('auto-zero blank answer counts as graded: attempt completes without teacher action', async () => {
    const attempt = await recalc({
        questions: [radio, manualQ],
        answers: [{ questionId: 'q1', selectedAnswer: 'a' }, { questionId: 'q2', selectedAnswer: '' }],
        results: [{ questionId: 'q2', gradingMode: 'manual', status: 'completed', finalScore: 0, teacherScore: null }],
    });
    assert.equal(attempt.gradingStatus, 'completed');
    assert.equal(attempt.finalScore, 2);
    assert.equal(attempt.teacherScore, null);
});
