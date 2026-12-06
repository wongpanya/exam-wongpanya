import { useEffect, useState } from 'react';
import { CheckCircle2, LoaderCircle, Save, UserCheck } from 'lucide-react';
import api from '../config/api';

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const formatScore = (value) => {
    if (!isFiniteNumber(value)) return '-';
    return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * Score entry for a teacher-graded (manual) essay answer. No AI involved:
 * the teacher reads the answer and types a score between 0 and the question maximum.
 */
const ManualScoreCard = ({
    attemptId,
    questionId,
    gradingResult,
    maxScore,
    onSaved,
    onSavedAndNext,
}) => {
    const max = isFiniteNumber(gradingResult?.maxScore) ? gradingResult.maxScore : maxScore;
    const currentScore = isFiniteNumber(gradingResult?.finalScore) ? gradingResult.finalScore : null;
    const isScored = currentScore !== null;
    const isAutoZero = gradingResult?.status === 'completed'
        && (gradingResult?.rulesDecisions || []).some(item => item.rule === 'blank-answer-auto-zero');

    const [score, setScore] = useState(isScored ? String(currentScore) : '');
    const [reason, setReason] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');

    // Re-sync when the teacher moves to another question or the saved score changes.
    useEffect(() => {
        setScore(currentScore !== null ? String(currentScore) : '');
        setReason('');
        setError('');
        setNotice('');
    }, [questionId, currentScore]);

    const save = async (goNext) => {
        setError('');
        setNotice('');

        const numeric = Number(score);
        if (score.trim() === '' || !Number.isFinite(numeric)) {
            setError('กรุณากรอกคะแนน');
            return;
        }
        if (numeric < 0 || (isFiniteNumber(max) && numeric > max)) {
            setError(`คะแนนต้องอยู่ระหว่าง 0 ถึง ${formatScore(max)}`);
            return;
        }

        try {
            setSaving(true);
            await api.patch(
                `/grading/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/manual-score`,
                { score: numeric, reason: reason.trim() }
            );
            setNotice('บันทึกคะแนนแล้ว');
            if (goNext && onSavedAndNext) onSavedAndNext();
            else if (onSaved) onSaved();
        } catch (err) {
            setError(err?.response?.data?.message || err?.message || 'ไม่สามารถบันทึกคะแนนได้');
        } finally {
            setSaving(false);
        }
    };

    return (
        <form
            noValidate
            onSubmit={(event) => { event.preventDefault(); save(false); }}
            className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4 space-y-3 text-left"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900">
                    <UserCheck size={16} className="text-emerald-600" /> ให้คะแนนโดยอาจารย์
                </h4>
                <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${isScored ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
                    {isScored ? <><CheckCircle2 size={13} /> ให้คะแนนแล้ว {formatScore(currentScore)} / {formatScore(max)}</> : 'ยังไม่ได้ให้คะแนน'}
                </span>
            </div>

            {isAutoZero && (
                <div className="rounded bg-amber-50 p-2 text-xs leading-5 text-amber-800 border border-amber-200">
                    นักศึกษาไม่ได้ตอบข้อนี้ ระบบจึงให้ 0 คะแนนอัตโนมัติ — แก้คะแนนได้ที่นี่
                </div>
            )}
            {error && <div className="rounded bg-red-50 p-2 text-xs text-red-700 border border-red-200" role="alert">{error}</div>}
            {notice && <div className="rounded bg-green-50 p-2 text-xs text-green-800 border border-green-200" role="status">{notice}</div>}

            <div>
                <label htmlFor={`manual-score-${questionId}`} className="mb-1 block text-xs font-medium text-gray-700">
                    คะแนน (เต็ม {formatScore(max)})
                </label>
                <div className="flex flex-wrap items-center gap-2">
                    <input
                        id={`manual-score-${questionId}`}
                        type="number"
                        inputMode="decimal"
                        min="0"
                        max={isFiniteNumber(max) ? max : undefined}
                        step="0.5"
                        value={score}
                        onChange={(event) => setScore(event.target.value)}
                        disabled={saving}
                        className="w-28 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500 disabled:opacity-60"
                    />
                    <span className="text-sm text-gray-500">/ {formatScore(max)}</span>
                    {isFiniteNumber(max) && [
                        { label: '0', value: 0 },
                        { label: 'ครึ่ง', value: max / 2 },
                        { label: 'เต็ม', value: max },
                    ].map((preset) => (
                        <button
                            key={preset.label}
                            type="button"
                            disabled={saving}
                            onClick={() => setScore(String(preset.value))}
                            className="rounded-md border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-60"
                        >
                            {preset.label}
                        </button>
                    ))}
                </div>
            </div>

            <div>
                <label htmlFor={`manual-reason-${questionId}`} className="mb-1 block text-xs font-medium text-gray-700">
                    หมายเหตุ <span className="font-normal text-gray-400">(ไม่บังคับ, เก็บในประวัติการตรวจ)</span>
                </label>
                <textarea
                    id={`manual-reason-${questionId}`}
                    rows={2}
                    maxLength={2000}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    disabled={saving}
                    className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500 disabled:opacity-60"
                />
            </div>

            <div className="flex flex-wrap gap-2">
                <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    {saving ? <LoaderCircle size={16} className="animate-spin" /> : <Save size={16} />}
                    {isScored ? 'อัปเดตคะแนน' : 'บันทึกคะแนน'}
                </button>
                {onSavedAndNext && (
                    <button
                        type="button"
                        disabled={saving}
                        onClick={() => save(true)}
                        className="inline-flex items-center gap-2 rounded-lg border border-emerald-300 bg-white px-4 py-2 text-sm font-medium text-emerald-700 transition hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        บันทึกแล้วไปข้อถัดไป
                    </button>
                )}
            </div>
        </form>
    );
};

export default ManualScoreCard;
