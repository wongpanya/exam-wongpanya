/**
 * In-Memory Cheat Violation Tracker
 * 
 * เก็บจำนวน violation ต่อ student ต่อ session ใน memory
 * เพื่อลด DB queries ใน logCheatEvent (ไม่ต้อง CheatingLog.find() ทุกครั้ง)
 * 
 * Key format: "sessionId:studentId"
 */

const VIOLATION_EVENT_TYPES = [
    'tab_switch',
    'blur',
    'copy',
    'cut',
    'paste',
    'right_click',
    'print_screen',
    'devtools',
    'forbidden_key',
    'fullscreen_exit',
    'split_screen',
];

const violationCounts = new Map();
const MAX_ENTRIES = 50000;

function makeKey(sessionId, studentId) {
    return `${sessionId}:${studentId}`;
}

/**
 * เพิ่ม violation count แล้ว return count ปัจจุบัน
 * ใช้ async/await ในการ lazy load ข้อมูลตัวนับทุจริตจาก DB หากไม่มีอยู่ในหน่วยความจำ (กรณี Server Restart)
 */
async function increment(sessionId, studentId, amount = 1, options = {}) {
    const {
        alreadyPersisted = false,
        allowedEventTypes = VIOLATION_EVENT_TYPES,
        countFromDB = null,
    } = options;

    const key = makeKey(sessionId, studentId);

    // Lazy load: หากยังไม่มีประวัติในหน่วยความจำ ให้ดึงจำนวนเหตุการณ์ทุจริตที่ยังไม่ได้เคลียร์จาก DB
    if (!violationCounts.has(key)) {
        let dbCount;
        if (typeof countFromDB === 'function') {
            dbCount = await countFromDB(sessionId, studentId, allowedEventTypes);
        } else {
            const CheatingLog = require('../models/cheatingLogModel');
            dbCount = await CheatingLog.countDocuments({
                session: sessionId,
                student: studentId,
                isResolved: { $ne: true },
                eventType: { $in: allowedEventTypes },
            });
        }

        if (violationCounts.size >= MAX_ENTRIES) {
            const firstKey = violationCounts.keys().next().value;
            violationCounts.delete(firstKey);
        }

        const next = violationCounts.has(key)
            ? (alreadyPersisted
                ? Math.max(violationCounts.get(key) || 0, dbCount)
                : (violationCounts.get(key) || 0) + amount)
            : (alreadyPersisted ? dbCount : dbCount + amount);

        violationCounts.set(key, next);
        return next;
    }

    const current = violationCounts.get(key) || 0;
    const newCount = current + amount;
    violationCounts.set(key, newCount);
    return newCount;
}


/**
 * ดึง count ปัจจุบัน
 */
function get(sessionId, studentId) {
    return violationCounts.get(makeKey(sessionId, studentId)) || 0;
}

/**
 * Reset count เป็น 0 (เมื่อ unsuspend)
 */
function reset(sessionId, studentId) {
    violationCounts.delete(makeKey(sessionId, studentId));
}

/**
 * ลบทุก key ที่เริ่มด้วย sessionId (เมื่อสอบจบ/ลบ session)
 */
function clearSession(sessionId) {
    const prefix = `${sessionId}:`;
    let cleared = 0;
    for (const key of violationCounts.keys()) {
        if (key.startsWith(prefix)) {
            violationCounts.delete(key);
            cleared++;
        }
    }
    if (cleared > 0) {
        console.log(`[CheatTracker] Cleared ${cleared} entries for session ${sessionId}`);
    }
}

/**
 * ดึงขนาด Map ปัจจุบัน (สำหรับ monitoring)
 */
function size() {
    return violationCounts.size;
}

async function initFromDB(sessionId) {
    const CheatingLog = require('../models/cheatingLogModel');
    const counts = await CheatingLog.aggregate([
        {
            $match: {
                session: new (require('mongoose').Types.ObjectId)(sessionId),
                isResolved: { $ne: true },
                eventType: { $in: VIOLATION_EVENT_TYPES },
            }
        },
        { $group: { _id: '$student', count: { $sum: 1 } } },
    ]);
    counts.forEach(c => {
        violationCounts.set(makeKey(sessionId, c._id.toString()), c.count);
    });
    return counts.length;
}

module.exports = {
    VIOLATION_EVENT_TYPES,
    increment,
    get,
    reset,
    clearSession,
    size,
    initFromDB,
};
