import { useEffect, useRef, useState, useCallback } from 'react';
import api from '../config/api';
import { VIOLATION_TYPES, detectMobileSplitScreen } from '../utils/antiCheatHelpers';

export const isMobileOrTabletDevice = () => {
    if (typeof window === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
    const isTouchScreen = navigator.maxTouchPoints > 1;
    const isSmallScreen = window.innerWidth <= 1024;
    return isMobileUA || (isTouchScreen && isSmallScreen);
};

export const enterFullscreen = async () => {
    try {
        const elem = document.documentElement;
        if (elem.requestFullscreen) {
            await elem.requestFullscreen();
            return true;
        } else if (elem.webkitRequestFullscreen) {
            await elem.webkitRequestFullscreen();
            return true;
        } else if (elem.msRequestFullscreen) {
            await elem.msRequestFullscreen();
            return true;
        }
    } catch (err) {
        console.warn('Fullscreen request failed:', err);
    }
    return false;
};

export const exitFullscreen = async () => {
    try {
        if (document.fullscreenElement || document.webkitFullscreenElement) {
            if (document.exitFullscreen) {
                await document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                await document.webkitExitFullscreen();
            }
        }
    } catch (err) {
        console.warn('Exit fullscreen failed:', err);
    }
};

const FORBIDDEN_KEYS = [
    { key: 'F12', ctrl: false, shift: false },
    { key: 'p', ctrl: true, shift: false },
    { key: 'P', ctrl: true, shift: false },
    { key: 'i', ctrl: true, shift: true },
    { key: 'I', ctrl: true, shift: true },
    { key: 'j', ctrl: true, shift: true },
    { key: 'J', ctrl: true, shift: true },
    { key: 'u', ctrl: true, shift: false },
    { key: 'U', ctrl: true, shift: false },
    { key: 'PrintScreen', ctrl: false, shift: false },
];

const BLUR_GRACE_MS = 1500;
const SPLIT_SCREEN_COOLDOWN_MS = 15000;

const useAntiCheat = (examId, enabled = true, { onSuspend, onViolation } = {}) => {
    const [cheatCount, setCheatCount] = useState(0);
    const [isTabHidden, setIsTabHidden] = useState(false);
    const [warnings, setWarnings] = useState([]);
    const [isMobile] = useState(() => isMobileOrTabletDevice());
    const [isFullscreen, setIsFullscreen] = useState(() => {
        if (typeof document === 'undefined') return false;
        return !!(document.fullscreenElement || document.webkitFullscreenElement);
    });

    const logQueueRef = useRef([]);
    const flushTimerRef = useRef(null);
    const urgentFlushTimerRef = useRef(null);
    const blurGraceTimerRef = useRef(null);
    const cheatCountRef = useRef(0);
    const suppressRef = useRef(false);
    const wasFullscreenRef = useRef(false);
    const lastTabSwitchTimeRef = useRef(0);
    const wasSplitScreenRef = useRef(false);
    const lastSplitScreenTimeRef = useRef(0);
    const onSuspendRef = useRef(onSuspend);
    const onViolationRef = useRef(onViolation);

    // Keep isFullscreen in sync with document state
    useEffect(() => {
        const updateFullscreen = () => {
            setIsFullscreen(!!(document.fullscreenElement || document.webkitFullscreenElement));
        };

        document.addEventListener('fullscreenchange', updateFullscreen);
        document.addEventListener('webkitfullscreenchange', updateFullscreen);

        return () => {
            document.removeEventListener('fullscreenchange', updateFullscreen);
            document.removeEventListener('webkitfullscreenchange', updateFullscreen);
        };
    }, []);

    // Keep callback refs current to avoid stale closures
    useEffect(() => {
        onSuspendRef.current = onSuspend;
    }, [onSuspend]);

    useEffect(() => {
        onViolationRef.current = onViolation;
    }, [onViolation]);

    const syncCheatCount = useCallback((count) => {
        if (typeof count === 'number' && Number.isFinite(count)) {
            cheatCountRef.current = count;
            setCheatCount(count);
        }
    }, []);

    const suppressAntiCheat = useCallback(() => {
        suppressRef.current = true;
        logQueueRef.current = [];
        if (blurGraceTimerRef.current) {
            clearTimeout(blurGraceTimerRef.current);
            blurGraceTimerRef.current = null;
        }
        if (urgentFlushTimerRef.current) {
            clearTimeout(urgentFlushTimerRef.current);
            urgentFlushTimerRef.current = null;
        }
    }, []);

    const resetCheatStatus = useCallback(() => {
        logQueueRef.current = [];
        if (blurGraceTimerRef.current) {
            clearTimeout(blurGraceTimerRef.current);
            blurGraceTimerRef.current = null;
        }
        if (urgentFlushTimerRef.current) {
            clearTimeout(urgentFlushTimerRef.current);
            urgentFlushTimerRef.current = null;
        }
        suppressRef.current = false;
        wasSplitScreenRef.current = false;
        lastSplitScreenTimeRef.current = 0;
        lastTabSwitchTimeRef.current = 0;
        cheatCountRef.current = 0;
        setCheatCount(0);
        setWarnings([]);
        setIsTabHidden(false);
    }, []);

    const flushLogs = useCallback(async () => {
        if (logQueueRef.current.length === 0) return;

        const events = [...logQueueRef.current];
        logQueueRef.current = [];

        try {
            // Send all events as a single batch request
            const { data } = await api.post(
                `/exam-sessions/${examId}/cheat-log-batch`,
                { events }
            );

            if (typeof data.violationCount === 'number') {
                cheatCountRef.current = data.violationCount;
                setCheatCount(data.violationCount);
            }

            if (data.suspendStatus === 'suspended' && onSuspendRef.current) {
                onSuspendRef.current();
            }
        } catch {
            // If network fails and exam is still active, put events back in queue
            if (!suppressRef.current) {
                logQueueRef.current = [...events, ...logQueueRef.current];
            }
        }
    }, [examId]);

    // Queue log and flush periodically (or immediately for violations)
    const logEvent = useCallback((eventType, detail = '') => {
        if (suppressRef.current) return;

        logQueueRef.current.push({ eventType, detail });

        // Only count real violations (never count 'focus' resume events)
        if (!VIOLATION_TYPES.has(eventType)) {
            return;
        }

        const nextCount = cheatCountRef.current + 1;
        cheatCountRef.current = nextCount;
        setCheatCount(nextCount);
        setWarnings(prev => [
            ...prev.slice(-19),
            { eventType, detail, timestamp: new Date().toISOString() },
        ]);

        if (onViolationRef.current) {
            onViolationRef.current({ eventType, detail, count: nextCount });
        }

        if (eventType === 'fullscreen_exit' || eventType === 'split_screen') {
            if (urgentFlushTimerRef.current) clearTimeout(urgentFlushTimerRef.current);
            flushLogs();
        } else {
            // Debounce rapid violation events slightly to batch them
            if (urgentFlushTimerRef.current) clearTimeout(urgentFlushTimerRef.current);
            urgentFlushTimerRef.current = setTimeout(() => {
                flushLogs();
            }, 1000);
        }
    }, [flushLogs]);

    useEffect(() => {
        if (!enabled || !examId) return;

        suppressRef.current = false;
        wasFullscreenRef.current = !!(document.fullscreenElement || document.webkitFullscreenElement);

        const isDesktopOutsideFullscreen = () => (
            !isMobile && !(document.fullscreenElement || document.webkitFullscreenElement)
        );

        // Regular flush every 10 seconds for non-urgent events (e.g. 'focus')
        flushTimerRef.current = setInterval(flushLogs, 10000);

        // --- Visibility Change (Tab Switch / App Switch) ---
        const handleVisibilityChange = () => {
            if (suppressRef.current) return;

            if (document.hidden) {
                // Cancel any pending blur grace timer so tab_switch + blur do not double-count
                if (blurGraceTimerRef.current) {
                    clearTimeout(blurGraceTimerRef.current);
                    blurGraceTimerRef.current = null;
                }
                if (isDesktopOutsideFullscreen()) return;
                lastTabSwitchTimeRef.current = Date.now();
                setIsTabHidden(true);
                logEvent('tab_switch', isMobile ? 'App switched / hidden' : 'Tab hidden');
            } else {
                setIsTabHidden(false);
                if (!isDesktopOutsideFullscreen()) {
                    logEvent('focus', isMobile ? 'App resumed' : 'Tab visible again');
                }
            }
        };

        // --- Window Blur (with 1.5s grace period to ignore brief OS notifications/popups) ---
        const handleBlur = () => {
            if (suppressRef.current || document.hidden || isDesktopOutsideFullscreen()) return;

            if (blurGraceTimerRef.current) {
                clearTimeout(blurGraceTimerRef.current);
            }
            blurGraceTimerRef.current = setTimeout(() => {
                blurGraceTimerRef.current = null;
                if (!suppressRef.current && !document.hidden && !document.hasFocus() && !isDesktopOutsideFullscreen()) {
                    logEvent('blur', 'Window lost focus');
                }
            }, BLUR_GRACE_MS);
        };

        const handleFocus = () => {
            if (blurGraceTimerRef.current) {
                clearTimeout(blurGraceTimerRef.current);
                blurGraceTimerRef.current = null;
            }
        };

        // --- Fullscreen Violation (Desktop Only, counts toward unified quota) ---
        const handleFullscreenViolation = () => {
            const isFS = !!(document.fullscreenElement || document.webkitFullscreenElement);
            const wasFS = wasFullscreenRef.current;
            wasFullscreenRef.current = isFS;

            if (!isMobile && wasFS && !isFS && !suppressRef.current) {
                // Avoid double-counting if Alt+Tab already fired tab_switch moments ago
                if (document.hidden || Date.now() - lastTabSwitchTimeRef.current < 500) {
                    return;
                }
                logEvent('fullscreen_exit', 'Exited fullscreen mode');
            }
        };

        // --- Mobile Split Screen Detection (counts toward unified quota) ---
        let splitScreenDebounceTimer = null;
        const checkMobileSplitScreen = () => {
            if (!isMobile || suppressRef.current) return;

            const activeEl = document.activeElement;
            const isEditableFocused = Boolean(
                activeEl && (['INPUT', 'TEXTAREA'].includes(activeEl.tagName) || activeEl.isContentEditable)
            );

            const detection = detectMobileSplitScreen({
                innerWidth: window.innerWidth,
                innerHeight: window.innerHeight,
                screenWidth: window.screen?.width || 0,
                screenHeight: window.screen?.height || 0,
                screenAvailWidth: window.screen?.availWidth || 0,
                devicePixelRatio: window.devicePixelRatio || 1,
                orientationType: window.screen?.orientation?.type || '',
                isLandscapeMedia: typeof window.matchMedia === 'function'
                    ? window.matchMedia('(orientation: landscape)').matches
                    : null,
                visualViewportHeight: window.visualViewport?.height || null,
                isEditableFocused,
            });

            if (detection.isSplitScreen) {
                const now = Date.now();
                if (!wasSplitScreenRef.current || now - lastSplitScreenTimeRef.current >= SPLIT_SCREEN_COOLDOWN_MS) {
                    wasSplitScreenRef.current = true;
                    lastSplitScreenTimeRef.current = now;
                    logEvent('split_screen', `Split screen detected: ${window.innerWidth}px (screen: ${detection.expectedWidth}px)`);
                }
            } else {
                wasSplitScreenRef.current = false;
            }
        };

        const handleResize = () => {
            if (isMobile) {
                if (splitScreenDebounceTimer) clearTimeout(splitScreenDebounceTimer);
                splitScreenDebounceTimer = setTimeout(checkMobileSplitScreen, 400);
            }
        };

        // --- Copy/Cut/Paste ---
        const handleCopy = (e) => {
            e.preventDefault();
            if (!isDesktopOutsideFullscreen()) {
                logEvent('copy', 'Attempted copy');
            }
        };

        const handleCut = (e) => {
            e.preventDefault();
            if (!isDesktopOutsideFullscreen()) {
                logEvent('cut', 'Attempted cut');
            }
        };

        const handlePaste = (e) => {
            e.preventDefault();
            if (!isDesktopOutsideFullscreen()) {
                logEvent('paste', 'Attempted paste');
            }
        };

        // --- Right Click ---
        const handleContextMenu = (e) => {
            e.preventDefault();
            if (!isDesktopOutsideFullscreen()) {
                logEvent('right_click', 'Attempted right click');
            }
        };

        // --- Forbidden Keys ---
        const handleKeyDown = (e) => {
            for (const fk of FORBIDDEN_KEYS) {
                const ctrlMatch = fk.ctrl ? (e.ctrlKey || e.metaKey) : true;
                const shiftMatch = fk.shift ? e.shiftKey : true;

                if (e.key === fk.key && ctrlMatch && shiftMatch) {
                    e.preventDefault();
                    e.stopPropagation();

                    if (!isDesktopOutsideFullscreen()) {
                        if (e.key === 'PrintScreen') {
                            logEvent('print_screen', 'PrintScreen pressed');
                        } else if (e.key === 'F12') {
                            logEvent('devtools', 'F12 pressed');
                        } else {
                            logEvent('forbidden_key', `${e.ctrlKey ? 'Ctrl+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}`);
                        }
                    }
                    return;
                }
            }
        };

        // Attach listeners
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('blur', handleBlur);
        window.addEventListener('focus', handleFocus);
        document.addEventListener('copy', handleCopy);
        document.addEventListener('cut', handleCut);
        document.addEventListener('paste', handlePaste);
        document.addEventListener('contextmenu', handleContextMenu);
        document.addEventListener('keydown', handleKeyDown, true);

        if (!isMobile) {
            document.addEventListener('fullscreenchange', handleFullscreenViolation);
            document.addEventListener('webkitfullscreenchange', handleFullscreenViolation);
        } else {
            window.addEventListener('resize', handleResize);
            window.addEventListener('orientationchange', handleResize);
            splitScreenDebounceTimer = setTimeout(checkMobileSplitScreen, 1200);
        }

        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            window.removeEventListener('blur', handleBlur);
            window.removeEventListener('focus', handleFocus);
            document.removeEventListener('copy', handleCopy);
            document.removeEventListener('cut', handleCut);
            document.removeEventListener('paste', handlePaste);
            document.removeEventListener('contextmenu', handleContextMenu);
            document.removeEventListener('keydown', handleKeyDown, true);

            if (!isMobile) {
                document.removeEventListener('fullscreenchange', handleFullscreenViolation);
                document.removeEventListener('webkitfullscreenchange', handleFullscreenViolation);
            } else {
                window.removeEventListener('resize', handleResize);
                window.removeEventListener('orientationchange', handleResize);
                if (splitScreenDebounceTimer) clearTimeout(splitScreenDebounceTimer);
            }

            if (blurGraceTimerRef.current) clearTimeout(blurGraceTimerRef.current);
            if (flushTimerRef.current) clearInterval(flushTimerRef.current);
            if (urgentFlushTimerRef.current) clearTimeout(urgentFlushTimerRef.current);

            // Flush remaining logs only if not intentionally suppressed (e.g. post-submit)
            if (!suppressRef.current && logQueueRef.current.length > 0) {
                flushLogs();
            }
        };
    }, [enabled, examId, isMobile, logEvent, flushLogs]);

    return {
        cheatCount,
        isTabHidden,
        isFullscreen,
        isMobile,
        warnings,
        resetCheatStatus,
        syncCheatCount,
        suppressAntiCheat,
    };
};

export default useAntiCheat;
