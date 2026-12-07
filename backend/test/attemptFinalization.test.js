const test = require('node:test');
const assert = require('node:assert/strict');
const ExamAttempt = require('../src/models/examAttemptModel');
const { buildUnfinalizedAttemptsFilter } = require('../src/utils/attemptFinalization');

const gradedBranch = filter => filter.$or.find(branch => branch.status && branch.status.$in);

test('session end also picks up in-progress attempts', () => {
    const filter = buildUnfinalizedAttemptsFilter('s1');
    assert.equal(filter.session, 's1');
    assert.deepEqual(filter.$or[0], { status: 'in-progress' });
});

test('suspended and submitted attempts are matched when never prepared (score null)', () => {
    const branch = gradedBranch(buildUnfinalizedAttemptsFilter('s1'));
    assert.deepEqual(branch.status.$in, ['suspended', 'submitted']);
    assert.equal(branch.score, null);
});

test('regression: the schema default gradingStatus is matched, so suspended attempts get graded', () => {
    // Every attempt is created with this default, so the filter must include it;
    // a filter on null/undefined alone never matched and suspended attempts were never graded.
    const defaultStatus = ExamAttempt.schema.path('gradingStatus').defaultValue;
    assert.equal(defaultStatus, 'not-required');
    const branch = gradedBranch(buildUnfinalizedAttemptsFilter('s1'));
    assert.ok(branch.gradingStatus.$in.includes(defaultStatus));
    assert.ok(branch.gradingStatus.$in.includes(null), 'legacy documents without the field still match');
});

test('attempts that already have a grading status are not re-processed', () => {
    const branch = gradedBranch(buildUnfinalizedAttemptsFilter('s1'));
    for (const status of ['pending', 'processing', 'completed', 'needs-review', 'awaiting-teacher', 'failed']) {
        assert.equal(branch.gradingStatus.$in.includes(status), false, status);
    }
});
