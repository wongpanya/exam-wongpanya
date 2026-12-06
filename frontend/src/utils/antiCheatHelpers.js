export const VIOLATION_TYPES = new Set([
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
]);

export const VIOLATION_LABELS = {
    tab_switch: 'สลับแท็บ / ออกจากหน้าต่างสอบ',
    blur: 'ออกจากหน้าต่างสอบ',
    copy: 'คัดลอกข้อความ',
    cut: 'ตัดข้อความ',
    paste: 'วางข้อความ',
    right_click: 'คลิกขวา',
    print_screen: 'แคปหน้าจอ (Print Screen)',
    devtools: 'เปิดหน้าต่างนักพัฒนา (DevTools)',
    forbidden_key: 'กดปุ่มลัดต้องห้าม',
    fullscreen_exit: 'ออกจากโหมดเต็มจอ (Fullscreen)',
    split_screen: 'แบ่งหน้าจอ (Split Screen)',
};

/**
 * Return a human-readable Thai label for an anti-cheat violation event.
 */
export const getViolationLabel = (eventType, { isMobile = false, detail = '' } = {}) => {
    if (eventType === 'tab_switch' && isMobile) {
        return 'สลับไปยังแอปอื่น / ออกจากหน้าจอสอบ';
    }
    return VIOLATION_LABELS[eventType] || detail || eventType || 'ไม่ทราบ';
};

/**
 * Detect genuine mobile/tablet split-screen without false positives from virtual keyboards
 * or Android devices reporting physical pixels in window.screen.
 */
export const detectMobileSplitScreen = ({
    innerWidth = 0,
    innerHeight = 0,
    screenWidth = 0,
    screenHeight = 0,
    screenAvailWidth = 0,
    devicePixelRatio = 1,
    orientationType = '',
    isLandscapeMedia = null,
    visualViewportHeight = null,
    isEditableFocused = false,
} = {}) => {
    if (isEditableFocused) {
        return { isSplitScreen: false, expectedWidth: 0, reason: 'editable_focused' };
    }

    // Virtual keyboard shrinks visualViewport.height relative to layout viewport height
    if (visualViewportHeight && innerHeight && visualViewportHeight < innerHeight * 0.85) {
        return { isSplitScreen: false, expectedWidth: 0, reason: 'keyboard_open' };
    }

    let isLandscape = false;
    if (typeof orientationType === 'string' && orientationType.startsWith('landscape')) {
        isLandscape = true;
    } else if (typeof orientationType === 'string' && orientationType.startsWith('portrait')) {
        isLandscape = false;
    } else if (typeof isLandscapeMedia === 'boolean') {
        isLandscape = isLandscapeMedia;
    } else {
        // Fallback when orientation APIs are unavailable: if width matches portrait screen width
        // and height is substantially shorter than portrait screen height, assume a soft keyboard is open.
        const rawMinDim = screenWidth && screenHeight ? Math.min(screenWidth, screenHeight) : 0;
        const rawMaxDim = screenWidth && screenHeight ? Math.max(screenWidth, screenHeight) : 0;
        const useCssScale = devicePixelRatio > 1 && innerWidth > 0 && rawMinDim > 0 &&
            Math.abs((rawMinDim / devicePixelRatio) - innerWidth) / innerWidth < 0.25;
        const normMinDim = useCssScale ? rawMinDim / devicePixelRatio : rawMinDim;
        const normMaxDim = useCssScale ? rawMaxDim / devicePixelRatio : rawMaxDim;
        const likelyPortraitKeyboard = normMinDim > 0 && normMaxDim > 0 &&
            innerWidth <= normMinDim * 1.05 && innerHeight < normMaxDim * 0.75;
        isLandscape = !likelyPortraitKeyboard && innerWidth > innerHeight;
    }

    let expectedWidth = screenAvailWidth || screenWidth || 0;
    let expectedHeight = screenHeight || 0;
    if (screenWidth && screenHeight) {
        expectedWidth = isLandscape ? Math.max(screenWidth, screenHeight) : Math.min(screenWidth, screenHeight);
        expectedHeight = isLandscape ? Math.min(screenWidth, screenHeight) : Math.max(screenWidth, screenHeight);
    }

    // Normalize physical-pixel screen metrics (seen on some Android WebViews/browsers) to CSS pixels.
    // Require both width scaling AND larger vertical screen dimension so CSS-pixel tablets in split-screen are not misclassified.
    if (devicePixelRatio > 1 && expectedWidth > 0 && innerWidth > 0) {
        const cssExpected = expectedWidth / devicePixelRatio;
        const verticalLooksPhysical = expectedHeight > 0 && innerHeight > 0 && expectedHeight > innerHeight * 1.5;
        if (verticalLooksPhysical && Math.abs(cssExpected - innerWidth) / innerWidth < 0.25) {
            expectedWidth = cssExpected;
        }
    }

    const isSplitScreen = expectedWidth > 0 && innerWidth > 0 && innerWidth < expectedWidth * 0.6;
    return {
        isSplitScreen,
        expectedWidth: Math.round(expectedWidth),
        reason: isSplitScreen ? 'split_screen' : 'normal',
    };
};
