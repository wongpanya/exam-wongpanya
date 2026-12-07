// Attempts that must be finalized/graded when a session ends:
//  - in-progress attempts (auto-submitted), and
//  - suspended or submitted attempts that were never prepared for grading.
// "Never prepared" means no grading status yet: either missing/null (legacy documents) or the
// schema default 'not-required' (every attempt created today), together with a null score.
// Once prepareAttemptGrading runs, score is set, so the attempt is not picked up again.
const buildUnfinalizedAttemptsFilter = sessionId => ({
    session: sessionId,
    $or: [
        { status: 'in-progress' },
        {
            status: { $in: ['suspended', 'submitted'] },
            gradingStatus: { $in: [null, 'not-required'] },
            score: null,
        },
    ],
});

module.exports = { buildUnfinalizedAttemptsFilter };
