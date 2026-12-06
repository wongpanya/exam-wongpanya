const ExamAttempt = require('../../models/examAttemptModel');
const Exam = require('../../models/examModel');
const GradingResult = require('../../models/gradingResultModel');

const isAiQuestion = question => question.type === 'text' && question.gradingMode === 'ai';
const isManualQuestion = question => question.type === 'text' && question.gradingMode === 'manual';
// Questions whose score lives in a GradingResult document (AI-graded or teacher-graded).
const isResultGradedQuestion = question => isAiQuestion(question) || isManualQuestion(question);

// Attempt grading states in which the final score is not yet trustworthy for students to see.
const NON_FINAL_GRADING_STATUSES = ['pending', 'processing', 'needs-review', 'awaiting-teacher', 'failed'];
const isScoreFinal = gradingStatus => !NON_FINAL_GRADING_STATUSES.includes(gradingStatus);

const getAnswer = (attempt, questionId) => attempt.answers.find(answer => answer.questionId === questionId);

const normalizeAnswer = (answer) => String(answer || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .sort()
    .join(',');

const scoreExactAnswer = (question, answer) => {
    if (!answer) return 0;
    return normalizeAnswer(answer.selectedAnswer) === normalizeAnswer(question.correctAnswer) ? (question.points || 1) : 0;
};

const recalculateAttemptScores = async (attemptId, { session = null } = {}) => {
    const queryOptions = session ? { session } : {};
    const attempt = await ExamAttempt.findById(attemptId, null, queryOptions);
    if (!attempt) return null;
    const exam = await Exam.findById(attempt.exam, null, queryOptions);
    if (!exam) return null;

    const gradedQuestions = exam.questions.filter(isResultGradedQuestion);
    const aiQuestions = gradedQuestions.filter(isAiQuestion);
    let objectiveScore = 0;
    for (const question of exam.questions) {
        if (!isResultGradedQuestion(question)) {
            objectiveScore += scoreExactAnswer(question, getAnswer(attempt, question.questionId));
        }
    }

    attempt.objectiveScore = objectiveScore;
    if (gradedQuestions.length === 0) {
        attempt.aiScore = null;
        attempt.teacherScore = null;
        attempt.finalScore = objectiveScore;
        attempt.score = objectiveScore;
        attempt.gradingStatus = 'not-required';
        await attempt.save(queryOptions);
        return attempt;
    }

    const results = await GradingResult.find({
        attempt: attempt._id,
        questionId: { $in: gradedQuestions.map(question => question.questionId) },
    }, null, queryOptions);
    const resultMap = new Map(results.map(result => [result.questionId, result]));
    const resultFor = question => resultMap.get(question.questionId);

    const sumFinal = () => gradedQuestions.reduce((sum, question) => sum + resultFor(question).finalScore, 0);
    const allFinalScoresAvailable = gradedQuestions.every(question => Number.isFinite(resultFor(question)?.finalScore));
    const allAiScoresAvailable = aiQuestions.every(question => Number.isFinite(resultFor(question)?.aiScore));
    const hasTeacherScore = gradedQuestions.some(question => Number.isFinite(resultFor(question)?.teacherScore));

    // aiScore = what the total would be if every AI mark were left untouched;
    // teacher-graded questions have no AI mark so they contribute their final score.
    attempt.aiScore = aiQuestions.length > 0 && allAiScoresAvailable && allFinalScoresAvailable
        ? objectiveScore + gradedQuestions.reduce((sum, question) => (
            sum + (isAiQuestion(question) ? resultFor(question).aiScore : resultFor(question).finalScore)
        ), 0)
        : null;
    attempt.teacherScore = hasTeacherScore && allFinalScoresAvailable ? objectiveScore + sumFinal() : null;
    attempt.finalScore = allFinalScoresAvailable ? objectiveScore + sumFinal() : null;
    attempt.score = attempt.finalScore;

    // A manual answer that has no score yet is "awaiting-teacher", not "pending" (which means AI queue).
    const statuses = gradedQuestions.map((question) => {
        const result = resultFor(question);
        const status = result?.status || 'pending';
        if (isManualQuestion(question)) return status === 'pending' ? 'awaiting-teacher' : status;
        return status;
    });
    if (statuses.includes('failed')) attempt.gradingStatus = 'failed';
    else if (statuses.includes('processing')) attempt.gradingStatus = 'processing';
    else if (statuses.includes('pending')) attempt.gradingStatus = 'pending';
    else if (statuses.includes('needs-review')) attempt.gradingStatus = 'needs-review';
    else if (statuses.includes('awaiting-teacher')) attempt.gradingStatus = 'awaiting-teacher';
    else attempt.gradingStatus = 'completed';

    await attempt.save(queryOptions);
    return attempt;
};

module.exports = {
    isAiQuestion,
    isManualQuestion,
    isResultGradedQuestion,
    NON_FINAL_GRADING_STATUSES,
    isScoreFinal,
    getAnswer,
    scoreExactAnswer,
    recalculateAttemptScores,
};
