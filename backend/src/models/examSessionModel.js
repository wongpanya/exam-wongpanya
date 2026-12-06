const mongoose = require('mongoose');

const examSessionSchema = new mongoose.Schema({
    exam: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Exam',
        required: true,
    },
    status: {
        type: String,
        enum: ['active', 'ended'],
        default: 'active',
    },
    qrRotateInterval: {
        type: Number,
        default: 10, // seconds
    },
    qrRefreshEnabled: {
        type: Boolean,
        default: true,
    },
    activeQrToken: {
        type: String,
        default: null,
    },
    autoStopAt: {
        type: Date,
        default: null,
    },
    cheatConfig: {
        tabSwitch: { type: Boolean, default: true },
        windowBlur: { type: Boolean, default: true },
        copyPaste: { type: Boolean, default: true },
        rightClick: { type: Boolean, default: true },
        printScreen: { type: Boolean, default: true },
        devTools: { type: Boolean, default: true },
        forbiddenKeys: { type: Boolean, default: true },
    },
    maxCheatEvents: {
        type: Number,
        default: 3, // Suspend when violation count reaches quota (0 = disabled)
    },
    shuffleQuestions: {
        type: Boolean,
        default: false,
    },
    shuffleChoices: {
        type: Boolean,
        default: false,
    },
    activeShortCode: {
        type: String,
        default: null,
    },
    shortCodeExpiresAt: {
        type: Date,
        default: null,
    },
    previousShortCode: {
        type: String,
        default: null,
    },
    previousShortCodeExpiresAt: {
        type: Date,
        default: null,
    },
    studentCount: {
        type: Number,
        default: 0,
    },
    submittedCount: {
        type: Number,
        default: 0,
    },
    startedAt: {
        type: Date,
        default: Date.now,
    },
    endedAt: {
        type: Date,
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
}, {
    timestamps: true,
});

examSessionSchema.index({ exam: 1, status: 1 });
examSessionSchema.index({ createdBy: 1 });
examSessionSchema.index({ activeShortCode: 1 }, { sparse: true });
examSessionSchema.index({ activeQrToken: 1 }, { sparse: true });
examSessionSchema.index({ exam: 1, createdAt: -1 });

const ExamSession = mongoose.model('ExamSession', examSessionSchema);

module.exports = ExamSession;
