import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import api from '../../config/api';
import { Plus, Trash2, GripVertical, Save, X, CheckCircle, Copy, Download, UserCheck } from 'lucide-react';
import RichTextEditor from '../../components/RichTextEditor';
import AIGradingConfig from '../../components/AIGradingConfig';

const createDefaultAiGrading = (points = 1, groundTruth = '') => ({
    groundTruths: groundTruth ? [groundTruth] : [''],
    rubricCriteria: [{
        rubricId: 'criterion-1',
        title: 'ความถูกต้องของคำตอบ',
        description: 'ประเมินความถูกต้องและความครบถ้วนตามโจทย์',
        maxScore: points,
    }],
    keyConcepts: [],
    language: 'th',
    providerPreference: 'system',
    modelPreference: '',
});

const createDefaultQuestion = () => ({
    type: 'radio',
    prompt: '',
    choices: [{ value: 'a', label: '' }, { value: 'b', label: '' }],
    correctAnswer: '',
    points: 1,
    gradingMode: 'exact',
    aiGrading: createDefaultAiGrading(1),
});

const normalizeQuestion = (question) => {
    if (question.type === 'text' && question.gradingMode === 'manual') {
        return {
            ...question,
            choices: [],
            correctAnswer: question.correctAnswer || '',
            aiGrading: question.aiGrading || createDefaultAiGrading(question.points),
        };
    }
    if (question.type !== 'text') {
        return { ...question, gradingMode: 'exact', aiGrading: question.aiGrading || createDefaultAiGrading(question.points) };
    }
    return {
        ...question,
        gradingMode: 'ai',
        choices: [],
        correctAnswer: '',
        aiGrading: question.gradingMode === 'ai' && question.aiGrading?.groundTruths?.length
            ? question.aiGrading
            : createDefaultAiGrading(question.points, question.correctAnswer),
    };
};

const EditExam = () => {
    const { id } = useParams();
    const navigate = useNavigate();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');
    const [providerSettings, setProviderSettings] = useState({ primary: 'gemini', fallbacks: [], providers: [] });

    const [title, setTitle] = useState('');
    const [durationMin, setDurationMin] = useState(30);
    const [category, setCategory] = useState('ทั่วไป');
    const [existingCategories, setExistingCategories] = useState([]);
    const [isNewCategory, setIsNewCategory] = useState(false);
    const [newCategoryName, setNewCategoryName] = useState('');
    const [questions, setQuestions] = useState([]);

    useEffect(() => {
        api.get('/grading/provider-settings')
            .then(({ data }) => setProviderSettings(data))
            .catch((fetchError) => console.error('Failed to fetch AI provider settings:', fetchError));
    }, []);

    // Export current questions as CSV
    const exportQuestionsAsCSV = () => {
        const bom = '\uFEFF';
        const header = 'QuestionType,Prompt,Option1,Option2,Option3,Option4,CorrectAnswer,Points';
        const escapeCSV = (val) => {
            const s = String(val ?? '');
            if (s.includes(',') || s.includes('"') || s.includes('\n')) {
                return '"' + s.replace(/"/g, '""') + '"';
            }
            return s;
        };
        // Strip HTML tags from prompt for CSV readability
        const stripHTML = (html) => {
            const div = document.createElement('div');
            div.innerHTML = html;
            return div.textContent || div.innerText || '';
        };
        const rows = questions.map((q) => {
            const type = q.type === 'text'
                ? (q.gradingMode === 'manual' ? 'อัตนัยตรวจเอง' : 'อัตนัย')
                : q.type === 'checkbox' ? 'checkbox' : 'ปรนัย';
            const prompt = stripHTML(q.prompt);
            const opts = [0, 1, 2, 3].map(i => q.choices?.[i]?.label || '');
            // Convert letters to 1-based numbers (pipe-separated for checkbox), or export essay ground truth
            let correctNum = '';
            if (q.type === 'text') {
                correctNum = q.gradingMode === 'manual'
                    ? (q.correctAnswer || '')
                    : (q.aiGrading?.groundTruths?.[0] || '');
            } else {
                correctNum = String(q.correctAnswer || '')
                    .split(',')
                    .filter(Boolean)
                    .map((answer) => {
                        const idx = q.choices?.findIndex(choice => choice.value === answer) ?? -1;
                        return idx >= 0 ? String(idx + 1) : answer;
                    })
                    .join('|');
            }
            return [type, prompt, ...opts, correctNum, q.points || 1].map(escapeCSV).join(',');
        });
        const content = bom + header + '\n' + rows.join('\n') + '\n';
        const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${title || 'exam'}_questions.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    useEffect(() => {
        const fetchExam = async () => {
            try {
                const user = JSON.parse(localStorage.getItem('user'));
                const config = {
                    headers: {
                        Authorization: `Bearer ${user.token}`,
                    },
                };

                const { data } = await api.get(`/exams/${id}`, config);
                setTitle(data.title);
                setDurationMin(data.durationMin);
                setCategory(data.category ? (typeof data.category === 'object' ? data.category.name : data.category) : 'ทั่วไป');
                setQuestions(data.questions.map(normalizeQuestion));
            } catch (err) {
                setError(err.response?.data?.message || 'Failed to fetch exam');
            } finally {
                setLoading(false);
            }
        };

        const fetchCategories = async () => {
            try {
                const user = JSON.parse(localStorage.getItem('user'));
                const config = {
                    headers: {
                        Authorization: `Bearer ${user.token}`,
                    },
                };
                const { data } = await api.get('/exams/categories', config);
                const names = Array.isArray(data) ? data.map(c => typeof c === 'object' && c !== null ? c.name : c) : [];
                const uniqueCats = Array.from(new Set([...names, 'ทั่วไป']));
                setExistingCategories(uniqueCats);
            } catch (err) {
                console.error('Failed to fetch categories:', err);
                setExistingCategories(['ทั่วไป']);
            }
        };

        fetchExam();
        fetchCategories();
    }, [id]);

    const addQuestion = () => {
        setQuestions([...questions, createDefaultQuestion()]);
    };

    const removeQuestion = (qIndex) => {
        if (questions.length <= 1) return;
        setQuestions(questions.filter((_, i) => i !== qIndex));
    };

    const duplicateQuestion = (qIndex) => {
        const original = questions[qIndex];
        const copy = {
            ...original,
            questionId: undefined,
            choices: original.choices.map(c => ({ ...c })),
            aiGrading: {
                ...original.aiGrading,
                groundTruths: [...(original.aiGrading?.groundTruths || [])],
                keyConcepts: [...(original.aiGrading?.keyConcepts || [])],
                rubricCriteria: (original.aiGrading?.rubricCriteria || []).map(item => ({ ...item })),
            },
        };
        const updated = [...questions];
        updated.splice(qIndex + 1, 0, copy);
        setQuestions(updated);
    };

    const updateQuestion = (qIndex, field, value) => {
        const updated = [...questions];
        updated[qIndex] = { ...updated[qIndex], [field]: value };
        if (field === 'type') {
            const selectedAnswers = String(updated[qIndex].correctAnswer || '').split(',').filter(Boolean);
            updated[qIndex].correctAnswer = value === 'checkbox'
                ? [...new Set(selectedAnswers)].sort().join(',')
                : (selectedAnswers[0] || '');
        }
        setQuestions(updated);
    };

    const changeQuestionType = (qIndex, type) => {
        const updated = [...questions];
        const current = updated[qIndex];
        if (type === 'text-manual') {
            updated[qIndex] = {
                ...current,
                type: 'text',
                choices: [],
                correctAnswer: current.type === 'text' ? (current.correctAnswer || '') : '',
                gradingMode: 'manual',
                aiGrading: current.aiGrading || createDefaultAiGrading(current.points),
            };
        } else if (type === 'text') {
            updated[qIndex] = {
                ...current,
                type: 'text',
                choices: [],
                correctAnswer: '',
                gradingMode: 'ai',
                aiGrading: current.aiGrading || createDefaultAiGrading(current.points),
            };
        } else if (type === 'checkbox') {
            const selectedAnswers = String(current.correctAnswer || '').split(',').filter(Boolean);
            updated[qIndex] = {
                ...current,
                type: 'checkbox',
                choices: current.choices?.length >= 2 ? current.choices : createDefaultQuestion().choices,
                correctAnswer: [...new Set(selectedAnswers)].sort().join(','),
                gradingMode: 'exact',
            };
        } else {
            // radio
            const selectedAnswers = String(current.correctAnswer || '').split(',').filter(Boolean);
            updated[qIndex] = {
                ...current,
                type: 'radio',
                choices: current.choices?.length >= 2 ? current.choices : createDefaultQuestion().choices,
                correctAnswer: selectedAnswers[0] || '',
                gradingMode: 'exact',
            };
        }
        setQuestions(updated);
    };

    const updatePoints = (qIndex, points) => {
        const updated = [...questions];
        const question = { ...updated[qIndex], points };
        if (question.gradingMode === 'ai' && question.aiGrading?.rubricCriteria?.length === 1) {
            question.aiGrading = {
                ...question.aiGrading,
                rubricCriteria: [{ ...question.aiGrading.rubricCriteria[0], maxScore: points }],
            };
        }
        updated[qIndex] = question;
        setQuestions(updated);
    };

    const testAiGrade = async (qIndex, studentAnswer) => {
        const question = questions[qIndex];
        const { data } = await api.post('/grading/grade', {
            preferredProvider: question.aiGrading.providerPreference || 'system',
            preferredModel: question.aiGrading.modelPreference || '',
            request: {
                question: question.prompt,
                groundTruths: question.aiGrading.groundTruths.filter(item => item.trim()),
                studentAnswer,
                rubric: question.aiGrading.rubricCriteria.map(item => ({
                    id: item.rubricId,
                    title: item.title,
                    description: item.description,
                    maxScore: Number(item.maxScore),
                })),
                keyConcepts: question.aiGrading.keyConcepts.filter(item => item.trim()),
                maxScore: Number(question.points),
                language: question.aiGrading.language || 'th',
            },
        });
        return data;
    };

    const selectCorrectAnswer = (qIndex, value) => {
        const updated = [...questions];
        const question = updated[qIndex];
        if (question.type === 'checkbox') {
            const selected = new Set(String(question.correctAnswer || '').split(',').filter(Boolean));
            if (selected.has(value)) selected.delete(value);
            else selected.add(value);
            updated[qIndex] = { ...question, correctAnswer: [...selected].sort().join(',') };
        } else {
            updated[qIndex] = { ...question, correctAnswer: value };
        }
        setQuestions(updated);
    };

    const isCorrectAnswer = (question, value) => (
        String(question.correctAnswer || '').split(',').includes(value)
    );

    const addChoice = (qIndex) => {
        const updated = [...questions];
        const nextValue = String.fromCharCode(97 + updated[qIndex].choices.length);
        updated[qIndex].choices = [
            ...updated[qIndex].choices,
            { value: nextValue, label: '' },
        ];
        setQuestions(updated);
    };

    const removeChoice = (qIndex, cIndex) => {
        const updated = [...questions];
        if (updated[qIndex].choices.length <= 2) return;
        const selectedIndexes = String(updated[qIndex].correctAnswer || '')
            .split(',')
            .filter(Boolean)
            .map(value => updated[qIndex].choices.findIndex(choice => choice.value === value))
            .filter(index => index >= 0 && index !== cIndex);
        updated[qIndex].choices = updated[qIndex].choices.filter((_, i) => i !== cIndex);
        updated[qIndex].choices = updated[qIndex].choices.map((c, i) => ({
            ...c,
            value: String.fromCharCode(97 + i),
        }));
        updated[qIndex].correctAnswer = selectedIndexes
            .map(index => String.fromCharCode(97 + index - (index > cIndex ? 1 : 0)))
            .sort()
            .join(',');
        setQuestions(updated);
    };

    const updateChoiceLabel = (qIndex, cIndex, label) => {
        const updated = [...questions];
        updated[qIndex].choices = updated[qIndex].choices.map((c, i) =>
            i === cIndex ? { ...c, label } : c
        );
        setQuestions(updated);
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        setSuccess('');

        if (!title.trim()) {
            setError('กรุณาใส่ชื่อข้อสอบ');
            return;
        }

        for (let i = 0; i < questions.length; i++) {
            const q = questions[i];
            if (!q.prompt.trim()) {
                setError(`กรุณาใส่คำถามข้อที่ ${i + 1}`);
                return;
            }
            if (q.type === 'text' && q.gradingMode === 'manual') {
                // Teacher-graded essay: nothing else to validate (reference answer is optional).
                continue;
            }
            if (q.type === 'text' && q.gradingMode === 'ai') {
                const groundTruths = q.aiGrading?.groundTruths?.filter(item => item.trim()) || [];
                const rubric = q.aiGrading?.rubricCriteria || [];
                const rubricTotal = rubric.reduce((sum, item) => sum + Number(item.maxScore || 0), 0);
                const rubricIds = rubric.map(item => item.rubricId.trim()).filter(Boolean);
                if (groundTruths.length === 0) {
                    setError(`กรุณาใส่ Ground Truth อย่างน้อย 1 คำตอบในข้อ ${i + 1}`);
                    return;
                }
                if (rubric.length === 0 || rubric.some(item => !item.rubricId.trim() || !item.title.trim() || !item.description.trim() || Number(item.maxScore) <= 0)) {
                    setError(`กรุณากรอก Rubric ของข้อ ${i + 1} ให้ครบ`);
                    return;
                }
                if (new Set(rubricIds).size !== rubricIds.length) {
                    setError(`Rubric ID ของข้อ ${i + 1} ต้องไม่ซ้ำกัน`);
                    return;
                }
                if (Math.abs(rubricTotal - Number(q.points)) > 0.000001) {
                    setError(`ผลรวมคะแนน Rubric ของข้อ ${i + 1} ต้องเท่ากับ ${q.points}`);
                    return;
                }
            } else {
                for (let j = 0; j < q.choices.length; j++) {
                    if (!q.choices[j].label.trim()) {
                        setError(`กรุณาใส่ตัวเลือกข้อ ${i + 1} ตัวเลือกที่ ${j + 1}`);
                        return;
                    }
                }
                if (!q.correctAnswer) {
                    setError(`กรุณาเลือกคำตอบที่ถูกต้องของข้อ ${i + 1}`);
                    return;
                }
            }
        }

        setSaving(true);

        try {
            const user = JSON.parse(localStorage.getItem('user'));
            const config = {
                headers: {
                    Authorization: `Bearer ${user.token}`,
                },
            };

            await api.put(`/exams/${id}`, { title, durationMin, questions, category }, config);
            setSuccess('บันทึกข้อสอบสำเร็จ!');
            setTimeout(() => navigate('/teacher/exams'), 1500);
        } catch (err) {
            setError(err.response?.data?.message || 'เกิดข้อผิดพลาดในการบันทึกข้อสอบ');
        } finally {
            setSaving(false);
        }
    };

    if (loading) {
        return (
            <div className="flex justify-center items-center h-64">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div>
                    <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">แก้ไขข้อสอบ</h1>
                    <p className="text-gray-500 mt-1">แก้ไขรายละเอียดข้อสอบและคำถาม</p>
                </div>
                {questions.length > 0 && (
                    <button
                        type="button"
                        onClick={exportQuestionsAsCSV}
                        className="px-4 py-2 text-sm font-medium text-indigo-600 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition flex items-center gap-1.5"
                    >
                        <Download size={16} /> ดาวน์โหลด CSV
                    </button>
                )}
            </div>

            {error && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4">
                    <p className="text-red-600 text-sm">{error}</p>
                </div>
            )}

            {success && (
                <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                    <p className="text-green-600 text-sm">{success}</p>
                </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-6">
                {/* Exam Info */}
                <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4 sm:p-6 space-y-4">
                    <h2 className="text-lg font-semibold text-gray-900">ข้อมูลข้อสอบ</h2>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">ชื่อข้อสอบ</label>
                            <input
                                type="text"
                                value={title}
                                onChange={(e) => setTitle(e.target.value)}
                                placeholder="เช่น Midterm Quiz - Network Basics"
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none text-sm"
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">เวลาสอบ (นาที)</label>
                            <input
                                type="number"
                                min="1"
                                value={durationMin}
                                onChange={(e) => setDurationMin(Number(e.target.value))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none text-sm"
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">หมวดหมู่ข้อสอบ</label>
                            <select
                                value={isNewCategory ? 'new' : category}
                                onChange={(e) => {
                                    if (e.target.value === 'new') {
                                        setIsNewCategory(true);
                                        setCategory(newCategoryName);
                                    } else {
                                        setIsNewCategory(false);
                                        setCategory(e.target.value);
                                    }
                                }}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none text-sm bg-white"
                            >
                                {Array.from(new Set([...existingCategories, category, 'ทั่วไป'].filter(c => typeof c === 'string' && c !== ''))).map((cat) => (
                                    <option key={cat} value={cat}>{cat}</option>
                                ))}
                                <option value="new">+ สร้างหมวดหมู่ใหม่...</option>
                            </select>
                            {isNewCategory && (
                                <input
                                    type="text"
                                    value={newCategoryName}
                                    onChange={(e) => {
                                        setNewCategoryName(e.target.value);
                                        setCategory(e.target.value);
                                    }}
                                    placeholder="กรอกชื่อหมวดหมู่ใหม่..."
                                    className="mt-2 w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none text-sm"
                                />
                            )}
                        </div>
                    </div>
                </div>

                {/* Questions */}
                <div className="space-y-4">
                    {questions.map((q, qIndex) => (
                        <div key={qIndex} className="bg-white rounded-xl shadow-sm border border-gray-100 p-4 sm:p-6 space-y-4">
                            <div className="flex items-start justify-between gap-3">
                                <div className="flex items-center gap-2 text-gray-400">
                                    <GripVertical size={18} />
                                    <h3 className="text-lg font-semibold text-gray-900">
                                        ข้อที่ {qIndex + 1}
                                    </h3>
                                </div>
                                <div className="flex items-center gap-2">
                                    <select
                                        value={q.type === 'text' ? (q.gradingMode === 'manual' ? 'text-manual' : 'text') : q.type}
                                        onChange={(e) => changeQuestionType(qIndex, e.target.value)}
                                        className="px-2.5 py-1 text-sm border border-gray-300 rounded-lg bg-white focus:ring-2 focus:ring-indigo-500 outline-none font-medium text-gray-700"
                                        aria-label={`ประเภทคำถามข้อที่ ${qIndex + 1}`}
                                    >
                                        <option value="radio">ปรนัย (เลือกคำตอบเดียว)</option>
                                        <option value="checkbox">ปรนัยหลายคำตอบ (Checkbox)</option>
                                        <option value="text">อัตนัย (ตรวจด้วย AI)</option>
                                        <option value="text-manual">อัตนัย (อาจารย์ตรวจเอง)</option>
                                    </select>
                                    <div className="flex items-center gap-1">
                                        <label className="text-xs text-gray-500">คะแนน:</label>
                                        <input
                                            type="number"
                                            min="1"
                                            value={q.points}
                                            onChange={(e) => updatePoints(qIndex, Number(e.target.value))}
                                            className="w-16 px-2 py-1 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 outline-none"
                                        />
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => duplicateQuestion(qIndex)}
                                        className="p-1.5 text-indigo-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition"
                                        title="คัดลอกข้อนี้"
                                    >
                                        <Copy size={18} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => removeQuestion(qIndex)}
                                        className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                                        title="ลบคำถาม"
                                    >
                                        <Trash2 size={18} />
                                    </button>
                                </div>
                            </div>

                            {/* Prompt */}
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">คำถาม</label>
                                <RichTextEditor
                                    content={q.prompt}
                                    onChange={(html) => updateQuestion(qIndex, 'prompt', html)}
                                    placeholder="พิมพ์คำถามที่นี่..."
                                />
                            </div>

                            {q.type === 'text' && q.gradingMode === 'manual' ? (
                                <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
                                    <div className="flex items-start gap-2">
                                        <UserCheck size={18} className="mt-0.5 flex-shrink-0 text-emerald-600" />
                                        <div>
                                            <p className="text-sm font-semibold text-emerald-900">อาจารย์ตรวจและให้คะแนนเอง</p>
                                            <p className="text-xs text-emerald-800">
                                                ไม่ใช้ AI — หลังนักศึกษาส่งข้อสอบ ข้อนี้จะรอให้อาจารย์เปิดอ่านคำตอบและกรอกคะแนน (0 ถึง {q.points} คะแนน)
                                                ที่หน้า &quot;ผู้เข้าสอบ&quot; นักศึกษาจะเห็นคะแนนรวมหลังอาจารย์ตรวจครบทุกข้อ
                                            </p>
                                        </div>
                                    </div>
                                    <div>
                                        <label className="block text-sm font-medium text-gray-700 mb-1">
                                            แนวคำตอบ / เกณฑ์ให้คะแนน <span className="text-gray-400 font-normal">(ไม่บังคับ, อาจารย์เห็นเท่านั้น)</span>
                                        </label>
                                        <textarea
                                            rows={3}
                                            value={q.correctAnswer || ''}
                                            onChange={(e) => updateQuestion(qIndex, 'correctAnswer', e.target.value)}
                                            placeholder="จดแนวคำตอบหรือเกณฑ์ไว้ใช้อ้างอิงตอนตรวจ..."
                                            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-sm bg-white"
                                        />
                                    </div>
                                </div>
                            ) : q.type === 'text' && q.gradingMode === 'ai' ? (
                                <AIGradingConfig
                                    value={q.aiGrading}
                                    points={q.points}
                                    providerSettings={providerSettings}
                                    onChange={(next) => updateQuestion(qIndex, 'aiGrading', next)}
                                    onTest={(studentAnswer) => testAiGrade(qIndex, studentAnswer)}
                                />
                            ) : (
                            /* Choices - clickable cards */
                            <div className="space-y-2">
                                <label className="block text-sm font-medium text-gray-700">
                                    ตัวเลือก <span className="text-gray-400 font-normal">
                                        ({q.type === 'checkbox' ? 'เลือกคำตอบที่ถูกต้องได้ตั้งแต่ 1 ข้อขึ้นไป' : 'คลิกเพื่อเลือกคำตอบที่ถูกต้อง'})
                                    </span>
                                </label>
                                {q.choices.map((choice, cIndex) => (
                                    <div
                                        key={cIndex}
                                        className={`flex items-center gap-2 p-2 rounded-lg border-2 cursor-pointer transition-all ${isCorrectAnswer(q, choice.value)
                                            ? 'border-green-500 bg-green-50'
                                            : 'border-gray-200 hover:border-indigo-300 hover:bg-gray-50'
                                            }`}
                                        onClick={() => selectCorrectAnswer(qIndex, choice.value)}
                                    >
                                        <div className={`w-7 h-7 ${q.type === 'checkbox' ? 'rounded-md' : 'rounded-full'} flex items-center justify-center flex-shrink-0 transition-all ${isCorrectAnswer(q, choice.value)
                                            ? 'bg-green-500 text-white'
                                            : 'bg-gray-200 text-gray-500'
                                            }`}>
                                            {isCorrectAnswer(q, choice.value) ? (
                                                <CheckCircle size={16} />
                                            ) : (
                                                <span className="text-xs font-bold">{choice.value.toUpperCase()}</span>
                                            )}
                                        </div>

                                        <input
                                            type="text"
                                            value={choice.label}
                                            onChange={(e) => updateChoiceLabel(qIndex, cIndex, e.target.value)}
                                            onClick={(e) => e.stopPropagation()}
                                            placeholder={`ตัวเลือก ${choice.value.toUpperCase()}`}
                                            className="flex-1 px-3 py-1.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none text-sm bg-white"
                                        />
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                removeChoice(qIndex, cIndex);
                                            }}
                                            className="p-1 text-gray-400 hover:text-red-500 transition flex-shrink-0"
                                            title="ลบตัวเลือก"
                                        >
                                            <X size={16} />
                                        </button>
                                    </div>
                                ))}
                                <button
                                    type="button"
                                    onClick={() => addChoice(qIndex)}
                                    className="text-sm text-indigo-600 hover:text-indigo-700 font-medium flex items-center gap-1 mt-1"
                                >
                                    <Plus size={14} /> เพิ่มตัวเลือก
                                </button>
                            </div>
                            )}

                            {q.type !== 'text' && q.correctAnswer && (
                                <p className="text-xs text-green-600 font-medium">
                                    ✓ คำตอบที่ถูกต้อง: ตัวเลือก {q.correctAnswer.split(',').map(value => value.toUpperCase()).join(', ')}
                                </p>
                            )}
                        </div>
                    ))}
                </div>

                {/* Add Question Button */}
                <button
                    type="button"
                    onClick={addQuestion}
                    className="w-full py-3 border-2 border-dashed border-gray-300 rounded-xl text-gray-500 hover:border-indigo-400 hover:text-indigo-600 hover:bg-indigo-50 transition flex items-center justify-center gap-2 font-medium"
                >
                    <Plus size={20} /> เพิ่มคำถาม
                </button>

                {/* Submit */}
                <div className="flex flex-col sm:flex-row gap-3 pt-4">
                    <button
                        type="submit"
                        disabled={saving}
                        className="flex-1 sm:flex-none px-8 py-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-medium flex items-center justify-center gap-2 transition disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        <Save size={18} />
                        {saving ? 'กำลังบันทึก...' : 'บันทึกการแก้ไข'}
                    </button>
                    <button
                        type="button"
                        onClick={() => navigate('/teacher/exams')}
                        className="px-8 py-3 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-gray-50 transition"
                    >
                        ยกเลิก
                    </button>
                </div>
            </form>
        </div>
    );
};

export default EditExam;
