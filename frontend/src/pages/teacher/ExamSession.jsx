import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import api from '../../config/api';
import { getSocket } from '../../config/socket';
import { useDialog } from '../../components/DialogProvider';
import { Users, StopCircle, RefreshCw, Clock, AlertTriangle, Shield, Settings, Shuffle, Eye, EyeOff } from 'lucide-react';

const ExamSession = () => {
    const { id } = useParams();
    const navigate = useNavigate();
    const { showConfirm } = useDialog();
    const [exam, setExam] = useState(null);
    const [session, setSession] = useState(null);
    const [qrData, setQrData] = useState('');
    const [shortCode, setShortCode] = useState('');
    const [qrCountdown, setQrCountdown] = useState(0);
    const [students, setStudents] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    // Settings (shown before starting)
    const [showSettings, setShowSettings] = useState(true);
    const [rotateInterval, setRotateInterval] = useState(10);
    const [qrRefreshEnabled, setQrRefreshEnabled] = useState(true);
    const [shuffleQuestions, setShuffleQuestions] = useState(false);
    const [shuffleChoices, setShuffleChoices] = useState(false);

    const [maxCheatEvents, setMaxCheatEvents] = useState(3);
    const [refreshDisabled, setRefreshDisabled] = useState(false);
    const [codeVisible, setCodeVisible] = useState(false);
    const [linkCopied, setLinkCopied] = useState(false);

    const qrTimerRef = useRef(null);
    const countdownRef = useRef(null);

    const getConfig = () => {
        const user = JSON.parse(localStorage.getItem('user'));
        return {
            headers: { Authorization: `Bearer ${user.token}` },
        };
    };

    const fetchQR = useCallback(async () => {
        try {
            const { data } = await api.get(`/exam-sessions/${id}/qr`);
            // Backend sends token object, stringify for QR
            const tokenStr = typeof data.token === 'object' ? JSON.stringify(data.token) : data.token;
            setQrData(tokenStr);
            setShortCode(data.shortCode || '');
            setQrCountdown(qrRefreshEnabled ? rotateInterval : 0);
        } catch (err) {
            console.error('QR fetch failed:', err);
        }
    }, [id, rotateInterval, qrRefreshEnabled]);

    const fetchStudents = useCallback(async () => {
        try {
            const { data } = await api.get(`/exam-sessions/${id}/attempts`);
            setStudents(data);
        } catch (err) {
            console.error('Students fetch failed:', err);
        }
    }, [id]);

    const handleRefreshStudents = useCallback(async () => {
        if (refreshDisabled) return;
        setRefreshDisabled(true);
        await fetchStudents();
        setTimeout(() => {
            setRefreshDisabled(false);
        }, 3000);
    }, [fetchStudents, refreshDisabled]);

    // Check if there's an existing active session
    useEffect(() => {
        const checkExisting = async () => {
            try {
                const examRes = await api.get(`/exams/${id}`);
                setExam(examRes.data);

                const statusRes = await api.get(`/exam-sessions/${id}/status`);
                if (statusRes.data && statusRes.data.status === 'active') {
                    // Session already exists, skip settings
                    setSession(statusRes.data); // Backend returns the session object directly
                    setRotateInterval(statusRes.data.qrRotateInterval || 10);
                    setQrRefreshEnabled(statusRes.data.qrRefreshEnabled !== false);
                    setShuffleQuestions(statusRes.data.shuffleQuestions || false);
                    setShuffleChoices(statusRes.data.shuffleChoices || false);
                    setMaxCheatEvents(statusRes.data.maxCheatEvents ?? 3);
                    setShowSettings(false);
                    await fetchQR();
                    await fetchStudents();
                }
            } catch (err) {
                setError(err.response?.data?.message || 'Failed to load exam');
            } finally {
                setLoading(false);
            }
        };

        checkExisting();
    }, [id]);

    const handleStartSession = async () => {
        const confirmed = await showConfirm({
            title: 'เริ่ม session สอบ',
            message: `การสอบจะปิดอัตโนมัติเมื่อครบ ${exam?.durationMin || 0} นาที (เผื่อเวลาส่งคำตอบ 30 วินาที) และนักเรียนจะเข้าสอบต่อไม่ได้`,
            confirmText: 'เริ่มสอบ',
            variant: 'warning',
        });
        if (!confirmed) return;

        setLoading(true);
        try {
            const { data } = await api.post(
                `/exam-sessions/${id}/start`,
                { qrRotateInterval: rotateInterval, qrRefreshEnabled, shuffleQuestions, shuffleChoices, maxCheatEvents }
            );
            setSession(data);
            setShowSettings(false);
            await fetchQR();
            await fetchStudents();
        } catch (err) {
            setError(err.response?.data?.message || 'Failed to start');
        } finally {
            setLoading(false);
        }
    };

    // QR rotation timer
    useEffect(() => {
        if (!session || session.status === 'ended' || showSettings || !session.qrRefreshEnabled) return;

        qrTimerRef.current = setInterval(() => {
            fetchQR();
        }, rotateInterval * 1000);

        return () => {
            if (qrTimerRef.current) clearInterval(qrTimerRef.current);
        };
    }, [session, rotateInterval, fetchQR, showSettings]);

    // Socket.io for real-time student updates
    useEffect(() => {
        if (!session || session.status === 'ended' || showSettings) return;

        const socket = getSocket();
        if (!socket) return;

        socket.emit('join-session', session._id);

        const handleStudentJoined = (data) => {
            setStudents(prev => {
                if (prev.find(s => s._id === data._id)) return prev;
                return [...prev, data];
            });
        };

        const handleStudentSubmitted = (data) => {
            setStudents(prev => prev.map(s => {
                if (s.student?._id === data.studentId || s.student === data.studentId) {
                    return { ...s, status: 'submitted', score: data.score };
                }
                return s;
            }));
        };

        const handleStudentSuspended = (data) => {
            setStudents(prev => prev.map(s => {
                if (s.student?._id === data.studentId || s.student === data.studentId) {
                    return {
                        ...s,
                        status: 'suspended',
                        suspendCount: data.suspendCount !== undefined ? data.suspendCount : (s.suspendCount || 0) + 1,
                    };
                }
                return s;
            }));
        };

        const handleStudentUnsuspended = (data) => {
            setStudents(prev => prev.map(s => {
                if (s.student?._id === data.studentId || s.student === data.studentId) {
                    return { ...s, status: 'in-progress' };
                }
                return s;
            }));
        };

        socket.on('student-joined', handleStudentJoined);
        socket.on('student-submitted', handleStudentSubmitted);
        socket.on('student-suspended', handleStudentSuspended);
        socket.on('student-unsuspended', handleStudentUnsuspended);
        const handleSessionEnded = () => {
            setSession(prev => ({ ...prev, status: 'ended' }));
            setQrData('');
            setShortCode('');
        };
        socket.on('session-ended', handleSessionEnded);

        return () => {
            socket.off('student-joined', handleStudentJoined);
            socket.off('student-submitted', handleStudentSubmitted);
            socket.off('student-suspended', handleStudentSuspended);
            socket.off('student-unsuspended', handleStudentUnsuspended);
            socket.off('session-ended', handleSessionEnded);
            socket.emit('leave-session', session._id);
        };
    }, [session, showSettings]);

    // Countdown timer
    useEffect(() => {
        if (!session || session.status === 'ended' || showSettings || !session.qrRefreshEnabled) return;

        countdownRef.current = setInterval(() => {
            setQrCountdown(prev => (prev > 0 ? prev - 1 : 0));
        }, 1000);

        return () => {
            if (countdownRef.current) clearInterval(countdownRef.current);
        };
    }, [session, showSettings]);


    const handleStop = async () => {
        const ok = await showConfirm({
            title: 'หยุดการสอบ',
            message: 'คุณต้องการหยุดการสอบใช่หรือไม่?\nนักเรียนที่กำลังสอบจะไม่สามารถส่งคำตอบได้อีก',
            confirmText: 'หยุดสอบ',
            variant: 'danger',
        });
        if (!ok) return;

        try {
            await api.post(`/exam-sessions/${id}/stop`, {});
            setSession(prev => ({ ...prev, status: 'ended' }));
            if (qrTimerRef.current) clearInterval(qrTimerRef.current);
            if (countdownRef.current) clearInterval(countdownRef.current);
        } catch (err) {
            setError(err.response?.data?.message || 'Failed to stop exam');
        }
    };

    const handleCopyJoinLink = async () => {
        if (!qrData) return;
        await navigator.clipboard.writeText(`${window.location.origin}/student/join?code=${encodeURIComponent(qrData)}`);
        setLinkCopied(true);
        setTimeout(() => setLinkCopied(false), 2000);
    };

    if (loading) {
        return (
            <div className="flex justify-center items-center h-64">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
                <AlertTriangle className="mx-auto mb-2 text-red-500" size={32} />
                <p className="text-red-600">{error}</p>
                <button onClick={() => navigate(`/teacher/exams/${id}`)} className="mt-4 text-indigo-600 hover:underline">
                    ← กลับไปหน้าข้อสอบ
                </button>
            </div>
        );
    }

    // --- Settings Screen ---
    if (showSettings && !session) {
        return (
            <div className="max-w-lg mx-auto space-y-6">
                <div className="flex items-center gap-3">
                    <button
                        onClick={() => navigate(`/teacher/exams/${id}`)}
                        className="p-2 hover:bg-gray-100 rounded-lg transition"
                    >
                        <Settings size={20} className="text-gray-600" />
                    </button>
                    <div>
                        <h1 className="text-2xl font-bold text-gray-900">ตั้งค่าการสอบ</h1>
                        <p className="text-gray-500 text-sm">{exam?.title}</p>
                    </div>
                </div>

                <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6 space-y-6">
                    {/* QR Interval */}
                    <div>
                        <label className="flex items-center gap-3 cursor-pointer mb-4">
                            <input
                                type="checkbox"
                                className="hidden"
                                checked={qrRefreshEnabled}
                                onChange={(e) => setQrRefreshEnabled(e.target.checked)}
                            />
                            <div className={`relative w-12 h-6 rounded-full transition ${qrRefreshEnabled ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                                <div className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${qrRefreshEnabled ? 'translate-x-6' : ''}`} />
                            </div>
                            <div>
                                <span className="text-sm font-medium text-gray-700">รีเฟรช QR/PIN อัตโนมัติ</span>
                                <p className="text-xs text-gray-400">ปิดเพื่อใช้ QR, PIN และลิงก์เดิมตลอดเวลาสอบ</p>
                            </div>
                        </label>
                        {qrRefreshEnabled && (
                            <>
                        <label className="block text-sm font-medium text-gray-700 mb-2">
                            ⏱️ ความถี่หมุน QR Code (วินาที)
                        </label>
                        <div className="flex items-center gap-3">
                            <input
                                type="range"
                                min="5"
                                max="30"
                                step="5"
                                value={rotateInterval}
                                onChange={(e) => setRotateInterval(Number(e.target.value))}
                                className="flex-1"
                            />
                            <span className="text-lg font-bold text-indigo-600 w-10 text-center">
                                {rotateInterval}
                            </span>
                        </div>
                        <p className="text-xs text-gray-400 mt-1">
                            ยิ่งหมุนเร็ว ยิ่งปลอดภัย (แนะนำ 10 วินาที)
                        </p>
                            </>
                        )}
                    </div>

                    {/* Security Auto-Suspend */}
                    <div className="border-t border-gray-100 pt-4">
                        <label className="block text-sm font-medium text-gray-700 mb-3 flex items-center gap-2">
                            <Shield size={16} className="text-red-500" /> ระงับการสอบอัตโนมัติเมื่อ:
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-gray-50 p-4 rounded-lg text-sm text-gray-600">
                            {[
                                'สลับแท็บ / ย่อหน้าต่าง',
                                'คลิกนอกหน้าต่าง (Blur)',
                                'ออกจากโหมดเต็มจอ / แบ่งหน้าจอ',
                                'คัดลอก / วาง (Copy/Paste)',
                                'คลิกขวา (Right Click)',
                                'จับภาพหน้าจอ (PrintScreen)',
                                'เปิด DevTools (F12)',
                                'กดปุ่มลัดต้องห้าม (Ctrl+P, Ctrl+U, F12 ฯลฯ)'
                            ].map((label, index) => (
                                <div key={index} className="flex items-center gap-2">
                                    <Shield size={14} className="text-gray-400" />
                                    {label}
                                </div>
                            ))}
                        </div>


                        <div className="mt-4 bg-red-50 p-3 rounded-lg border border-red-100">
                            <label className="flex items-center gap-3 cursor-pointer mb-2">
                                <input
                                    type="checkbox"
                                    className="hidden"
                                    checked={maxCheatEvents > 0}
                                    onChange={(e) => setMaxCheatEvents(e.target.checked ? 3 : 0)}
                                />
                                <div className={`relative w-10 h-5 rounded-full transition ${maxCheatEvents > 0 ? 'bg-red-500' : 'bg-gray-300'}`}>
                                    <div className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${maxCheatEvents > 0 ? 'translate-x-5' : ''}`} />
                                </div>
                                <span className="text-sm font-medium text-gray-700">
                                    ระงับการสอบอัตโนมัติ (Auto-Suspend)
                                </span>
                            </label>

                            {maxCheatEvents > 0 && (
                                <div className="flex items-center gap-3 ml-1">
                                    <label className="text-sm font-medium text-gray-700 whitespace-nowrap">
                                        ⚠️ จำนวนครั้งที่ยอมให้ทำผิดกฎ:
                                    </label>
                                    <input
                                        type="number"
                                        min="1"
                                        max="20"
                                        value={maxCheatEvents}
                                        onChange={(e) => setMaxCheatEvents(Math.max(1, parseInt(e.target.value) || 1))}
                                        className="w-20 px-2 py-1 border border-gray-300 rounded text-center font-bold text-red-600 focus:ring-red-500 focus:border-red-500"
                                    />
                                    <p className="text-xs text-gray-500">
                                        (ครั้งที่ {maxCheatEvents} จะถูกระงับทันที)
                                    </p>
                                </div>
                            )}
                        </div>

                        <p className="text-xs text-gray-400 mt-2">
                            * หากเปิดใช้งาน เมื่อนักเรียนทำผิดกฎครบจำนวนครั้ง ระบบจะระงับการสอบทันที (Lock หน้าจอ)
                        </p>
                    </div>

                    {/* Shuffle */}
                    <div className="border-t border-gray-100 pt-4">
                        <div className="space-y-4">
                            <label className="flex items-center gap-3 cursor-pointer">
                                <input
                                    type="checkbox"
                                    className="hidden"
                                    checked={shuffleQuestions}
                                    onChange={(e) => setShuffleQuestions(e.target.checked)}
                                />
                                <div className={`relative w-12 h-6 rounded-full transition ${shuffleQuestions ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                                    <div className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${shuffleQuestions ? 'translate-x-6' : ''}`} />
                                </div>
                                <div>
                                    <span className="text-sm font-medium text-gray-700 flex items-center gap-1">
                                        <Shuffle size={14} /> สุ่มลำดับข้อสอบ
                                    </span>
                                    <p className="text-xs text-gray-400">นักเรียนแต่ละคนจะเห็นข้อสอบคนละลำดับ</p>
                                </div>
                            </label>

                            <label className="flex items-center gap-3 cursor-pointer">
                                <input
                                    type="checkbox"
                                    className="hidden"
                                    checked={shuffleChoices}
                                    onChange={(e) => setShuffleChoices(e.target.checked)}
                                />
                                <div className={`relative w-12 h-6 rounded-full transition ${shuffleChoices ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                                    <div className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${shuffleChoices ? 'translate-x-6' : ''}`} />
                                </div>
                                <div>
                                    <span className="text-sm font-medium text-gray-700 flex items-center gap-1">
                                        <Shuffle size={14} /> สุ่มลำดับตัวเลือกคำตอบ
                                    </span>
                                    <p className="text-xs text-gray-400">นักเรียนแต่ละคนจะเห็นตัวเลือกคำตอบคนละลำดับ</p>
                                </div>
                            </label>
                        </div>
                    </div>

                    {/* Duration info */}
                    <div className="bg-gray-50 rounded-lg p-3">
                        <p className="text-sm text-gray-600 flex items-center gap-2">
                            <Clock size={14} /> ระยะเวลาสอบ: <strong>{exam?.durationMin} นาที</strong>
                        </p>
                        <p className="text-xs text-gray-400 mt-1">
                            (กำหนดไว้ในข้อสอบ แก้ไขได้ที่หน้าแก้ไขข้อสอบ)
                        </p>
                    </div>
                </div>

                <button
                    onClick={handleStartSession}
                    className="w-full py-3 bg-green-600 hover:bg-green-700 text-white rounded-xl font-bold text-lg flex items-center justify-center gap-2 transition shadow-lg shadow-green-200"
                >
                    🚀 เริ่มสอบ
                </button>
            </div >
        );
    }

    const isEnded = session?.status === 'ended';

    return (
        <div className="space-y-6">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <div>
                    <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">
                        {isEnded ? '🔴 สอบเสร็จสิ้น' : '🟢 กำลังสอบ'}
                    </h1>
                    <p className="text-gray-500 mt-1">{exam?.title}</p>
                    <div className="flex items-center gap-2 mt-1 text-xs text-gray-400">
                        {shuffleQuestions && <span className="bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded">🔀 สุ่มข้อ</span>}
                        {shuffleChoices && <span className="bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded">🔀 สุ่มคำตอบ</span>}
                        <span className="bg-gray-100 px-2 py-0.5 rounded">{session?.qrRefreshEnabled ? `QR ทุก ${rotateInterval}s` : 'QR คงที่'}</span>
                    </div>
                    {session?.autoStopAt && !isEnded && (
                        <p className="text-xs text-amber-700 mt-1">ระบบจะปิด session อัตโนมัติ: {new Date(session.autoStopAt).toLocaleString('th-TH')}</p>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <button
                        onClick={() => navigate(`/teacher/exams/${id}/monitor`)}
                        className="px-4 py-2.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg font-medium flex items-center gap-2 transition text-sm border border-red-200"
                    >
                        <Shield size={16} /> ตรวจจับทุจริต
                    </button>
                    {!isEnded && (
                        <button
                            onClick={handleStop}
                            className="px-6 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium flex items-center gap-2 transition"
                        >
                            <StopCircle size={18} /> หยุดสอบ
                        </button>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* QR Code Section */}
                <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6 flex flex-col items-center">
                    <h2 className="text-lg font-semibold text-gray-900 mb-4">QR Code เข้าสอบ</h2>

                    {isEnded ? (
                        <div className="text-center py-12">
                            <p className="text-gray-500 text-lg">การสอบสิ้นสุดแล้ว</p>
                        </div>
                    ) : (
                        <>
                            <div className="bg-white p-4 rounded-xl border-2 border-indigo-100 shadow-inner">
                                {qrData ? (
                                    <QRCodeSVG
                                        value={qrData}
                                        size={320}
                                        level="M"
                                        includeMargin
                                        marginSize={4}
                                        bgColor="#ffffff"
                                        fgColor="#000000"
                                    />
                                ) : (
                                    <div className="w-[280px] h-[280px] flex items-center justify-center bg-gray-100 rounded">
                                        <RefreshCw className="animate-spin text-gray-400" size={32} />
                                    </div>
                                )}
                            </div>

                            {session?.qrRefreshEnabled ? <div className="mt-4 flex items-center gap-2 text-sm">
                                <Clock size={16} className="text-gray-400" />
                                <span className="text-gray-500">
                                    QR ใหม่ใน: <span className={`font-bold ${qrCountdown <= 3 ? 'text-red-500' : 'text-indigo-600'}`}>{qrCountdown}</span> วินาที
                                </span>
                            </div> : <p className="mt-4 text-sm text-green-700 font-medium">QR/PIN คงที่จนกว่าระบบจะปิด session อัตโนมัติ</p>}

                            <p className="text-xs text-gray-400 mt-2 text-center">
                                {session?.qrRefreshEnabled ? `QR หมุนทุก ${rotateInterval} วินาที • Token หมดอายุ ${rotateInterval + 5} วินาที` : 'ลิงก์และ QR ใช้ได้จนหมดเวลาสอบ'}
                            </p>

                            {!session?.qrRefreshEnabled && (
                                <button onClick={handleCopyJoinLink} className="mt-3 px-4 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg text-sm font-medium">
                                    {linkCopied ? 'คัดลอกลิงก์แล้ว' : 'คัดลอกลิงก์เข้าสอบ'}
                                </button>
                            )}

                            <div className="w-full border-t border-dashed border-gray-100 my-4"></div>

                            <div className="text-center w-full max-w-sm">
                                <p className="text-gray-500 text-sm font-medium">หรือกรอกรหัสเข้าสอบ (Join Code)</p>
                                <div className="mt-2 space-y-3">
                                    {shortCode ? (
                                        <>
                                            <div className="relative inline-block">
                                                <p className={`text-4xl sm:text-5xl font-black text-indigo-600 tracking-widest font-mono select-all bg-indigo-50 px-6 py-3.5 rounded-xl border border-indigo-100 shadow-sm transition-all duration-300 ${codeVisible ? '' : 'blur-[8px] select-none'}`}>
                                                    {`${shortCode.slice(0, 3)} ${shortCode.slice(3)}`}
                                                </p>
                                                {!codeVisible && (
                                                    <button
                                                        onClick={() => setCodeVisible(true)}
                                                        className="absolute inset-0 flex items-center justify-center bg-white/80 hover:bg-white border border-gray-200 rounded-xl px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:shadow transition-all cursor-pointer"
                                                        title="แสดงรหัส"
                                                    >
                                                        <Eye size={18} className="mr-2" />
                                                        แสดงรหัส
                                                    </button>
                                                )}
                                            </div>
                                            {codeVisible && (
                                                <button
                                                    onClick={() => setCodeVisible(false)}
                                                    className="inline-flex items-center gap-2 px-4 py-2 bg-gray-100 hover:bg-gray-200 border border-gray-200 rounded-lg text-sm font-medium text-gray-700 transition-all cursor-pointer"
                                                    title="ซ่อนรหัส"
                                                >
                                                    <EyeOff size={18} />
                                                    ซ่อนรหัส
                                                </button>
                                            )}
                                        </>
                                    ) : (
                                        <p className="text-4xl sm:text-5xl font-black text-indigo-600 tracking-widest font-mono select-all bg-indigo-50 px-6 py-3.5 rounded-xl border border-indigo-100 shadow-sm">
                                            --- ---
                                        </p>
                                    )}
                                </div>
                                <p className="text-[10px] sm:text-xs text-gray-400 mt-2">
                                    * กรอกรหัสนี้บนคอมพิวเตอร์ห้องแล็บเพื่อเข้าสอบโดยไม่ต้องใช้กล้อง
                                </p>
                            </div>
                        </>
                    )}
                </div>

                {/* Students Section */}
                <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
                    <div className="flex items-center justify-between mb-4">
                        <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                            <Users size={20} /> นักเรียนที่เข้าสอบ
                        </h2>
                        <span className="bg-indigo-50 text-indigo-700 px-3 py-1 rounded-full text-sm font-medium">
                            {students.length} คน
                        </span>
                    </div>

                    {students.length === 0 ? (
                        <div className="text-center py-12 text-gray-400">
                            <Users className="mx-auto mb-2" size={40} />
                            <p>ยังไม่มีนักเรียนเข้าสอบ</p>
                            <p className="text-xs mt-1">รอนักเรียนสแกน QR Code</p>
                        </div>
                    ) : (
                        <div className="space-y-2 max-h-96 overflow-y-auto">
                            {students.map((s) => (
                                <div
                                    key={s._id}
                                    className={`flex items-center justify-between p-3 rounded-lg ${s.status === 'submitted'
                                        ? 'bg-green-50 border border-green-200'
                                        : s.status === 'suspended'
                                        ? 'bg-red-50 border border-red-200'
                                        : 'bg-gray-50 border border-gray-200'
                                        }`}
                                >
                                    <div>
                                        <p className="font-medium text-gray-900 text-sm">
                                            {s.student?.firstName} {s.student?.lastName}
                                        </p>
                                        <p className="text-xs text-gray-500">{s.student?.email}</p>
                                    </div>
                                    <div className="text-right">
                                        {s.status === 'submitted' ? (
                                            <span className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded-full">
                                                ส่งแล้ว ({s.score}/{s.totalPoints})
                                            </span>
                                        ) : s.status === 'suspended' ? (
                                            <span className="text-xs bg-red-100 text-red-700 px-2 py-1 rounded-full font-bold">
                                                ถูกระงับสอบ{s.suspendCount > 0 ? ` (ครั้งที่ ${s.suspendCount})` : ''}
                                            </span>
                                        ) : (
                                            <span className="text-xs bg-yellow-100 text-yellow-700 px-2 py-1 rounded-full">
                                                กำลังสอบ{s.suspendCount > 0 ? ` (เคยระงับ ${s.suspendCount} ครั้ง)` : ''}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}

                    {!isEnded && (
                        <button
                            onClick={handleRefreshStudents}
                            disabled={refreshDisabled}
                            className={`mt-4 w-full py-2 text-sm rounded-lg transition flex items-center justify-center gap-1 ${
                                refreshDisabled 
                                    ? 'bg-gray-50 text-gray-400 cursor-not-allowed border border-gray-100' 
                                    : 'text-indigo-600 hover:bg-indigo-50 border border-transparent'
                            }`}
                        >
                            <RefreshCw size={14} className={refreshDisabled ? 'animate-spin' : ''} />
                            {refreshDisabled ? 'กำลังรีเฟรช...' : 'รีเฟรช'}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

export default ExamSession;
