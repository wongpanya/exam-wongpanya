const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const cheatTracker = require('../src/utils/cheatTracker');
const {
    DEFAULT_MAX_CHEAT_EVENTS,
    getEnabledViolationTypes,
    getMaxCheatEvents,
    shouldSuspendForCount,
} = require('../src/utils/antiCheatPolicy');

const helpersModuleUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/antiCheatHelpers.js')
).href;

test('cheatTracker: alreadyPersisted avoids double counting on cold cache and increments cleanly afterward', async () => {
    const sessionId = 'sess-cold-1';
    const studentId = 'stu-1';
    cheatTracker.clearSession(sessionId);

    // Simulates DB having 1 persisted violation log before increment() is called
    const count1 = await cheatTracker.increment(sessionId, studentId, 1, {
        alreadyPersisted: true,
        countFromDB: async () => 1,
    });
    assert.equal(count1, 1);

    // Warm cache: second violation increments from 1 -> 2
    const count2 = await cheatTracker.increment(sessionId, studentId, 1, {
        alreadyPersisted: true,
        countFromDB: async () => {
            throw new Error('Should not query DB on warm cache');
        },
    });
    assert.equal(count2, 2);

    cheatTracker.clearSession(sessionId);
});

test('cheatTracker: reset after unsuspend followed by alreadyPersisted does not double count', async () => {
    const sessionId = 'sess-reset-1';
    const studentId = 'stu-2';
    cheatTracker.clearSession(sessionId);

    await cheatTracker.increment(sessionId, studentId, 3, {
        alreadyPersisted: true,
        countFromDB: async () => 3,
    });
    assert.equal(cheatTracker.get(sessionId, studentId), 3);

    // Teacher unsuspends and marks old logs resolved
    cheatTracker.reset(sessionId, studentId);
    assert.equal(cheatTracker.get(sessionId, studentId), 0);

    // Next violation after unsuspend (1 unresolved log in DB)
    const afterResetCount = await cheatTracker.increment(sessionId, studentId, 1, {
        alreadyPersisted: true,
        countFromDB: async () => 1,
    });
    assert.equal(afterResetCount, 1);

    cheatTracker.clearSession(sessionId);
});

test('cheatTracker: VIOLATION_EVENT_TYPES excludes focus resume events', () => {
    assert.equal(cheatTracker.VIOLATION_EVENT_TYPES.includes('focus'), false);
    assert.equal(cheatTracker.VIOLATION_EVENT_TYPES.includes('fullscreen_exit'), true);
    assert.equal(cheatTracker.VIOLATION_EVENT_TYPES.includes('split_screen'), true);
});

test('antiCheatPolicy: unified quota defaults to 3, preserves 0, and controls suspension', () => {
    assert.equal(DEFAULT_MAX_CHEAT_EVENTS, 3);
    assert.equal(getMaxCheatEvents({}), 3);
    assert.equal(getMaxCheatEvents({ maxCheatEvents: null }), 3);
    assert.equal(getMaxCheatEvents({ maxCheatEvents: 0 }), 0);
    assert.equal(getMaxCheatEvents({ maxCheatEvents: 5 }), 5);

    // When disabled (0), never auto-suspend regardless of count
    assert.equal(shouldSuspendForCount(1, 0), false);
    assert.equal(shouldSuspendForCount(99, 0), false);

    // When quota is 3, warn at 1 and 2, suspend at 3
    assert.equal(shouldSuspendForCount(1, 3), false);
    assert.equal(shouldSuspendForCount(2, 3), false);
    assert.equal(shouldSuspendForCount(3, 3), true);
    assert.equal(shouldSuspendForCount(4, 3), true);

    const enabled = getEnabledViolationTypes({ cheatConfig: { windowBlur: true, tabSwitch: true } });
    assert.equal(enabled.includes('fullscreen_exit'), true);
    assert.equal(enabled.includes('split_screen'), true);
    assert.equal(enabled.includes('focus'), false);
});

test('antiCheatHelpers: detectMobileSplitScreen prevents keyboard and Android DPR false positives', async () => {
    const { detectMobileSplitScreen, getViolationLabel } = await import(helpersModuleUrl);

    // 1. Portrait phone (390x844) typing in textarea with soft keyboard shrinking innerHeight to 340
    const keyboardPortrait = detectMobileSplitScreen({
        innerWidth: 390,
        innerHeight: 340,
        screenWidth: 390,
        screenHeight: 844,
        devicePixelRatio: 3,
        orientationType: 'portrait-primary',
        isEditableFocused: true,
    });
    assert.equal(keyboardPortrait.isSplitScreen, false);

    // 2. Portrait phone where orientationType is missing and keyboard shrinks visualViewportHeight
    const keyboardVisualViewport = detectMobileSplitScreen({
        innerWidth: 390,
        innerHeight: 844,
        screenWidth: 390,
        screenHeight: 844,
        visualViewportHeight: 420,
        isEditableFocused: false,
    });
    assert.equal(keyboardVisualViewport.isSplitScreen, false);

    // 3. Portrait phone without orientationType or editable focus, height shrunk below width by keyboard
    const keyboardFallback = detectMobileSplitScreen({
        innerWidth: 390,
        innerHeight: 350,
        screenWidth: 390,
        screenHeight: 844,
        devicePixelRatio: 3,
    });
    assert.equal(keyboardFallback.isSplitScreen, false);

    // 4. Android device reporting physical pixels in screen.width (1080x2400) with DPR 3 and CSS innerWidth 360
    const androidPhysicalPixels = detectMobileSplitScreen({
        innerWidth: 360,
        innerHeight: 740,
        screenWidth: 1080,
        screenHeight: 2400,
        devicePixelRatio: 3,
        orientationType: 'portrait-primary',
    });
    assert.equal(androidPhysicalPixels.isSplitScreen, false);

    // 5. Genuine portrait split screen on tablet (screen 768x1024 CSS px, window narrowed to 360px)
    const genuinePortraitSplit = detectMobileSplitScreen({
        innerWidth: 360,
        innerHeight: 1024,
        screenWidth: 768,
        screenHeight: 1024,
        devicePixelRatio: 2,
        orientationType: 'portrait-primary',
    });
    assert.equal(genuinePortraitSplit.isSplitScreen, true);

    // 6. Genuine landscape split screen on tablet (screen 1024x768 CSS px, window narrowed to 500px)
    const genuineLandscapeSplit = detectMobileSplitScreen({
        innerWidth: 500,
        innerHeight: 768,
        screenWidth: 1024,
        screenHeight: 768,
        devicePixelRatio: 2,
        orientationType: 'landscape-primary',
    });
    assert.equal(genuineLandscapeSplit.isSplitScreen, true);

    assert.equal(getViolationLabel('fullscreen_exit'), 'ออกจากโหมดเต็มจอ (Fullscreen)');
    assert.equal(getViolationLabel('tab_switch', { isMobile: true }), 'สลับไปยังแอปอื่น / ออกจากหน้าจอสอบ');
});
