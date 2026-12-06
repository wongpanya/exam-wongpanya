const DEFAULT_MAX_CHEAT_EVENTS = 3;

const EVENT_CONFIG_KEY_MAP = {
    tab_switch: 'tabSwitch',
    blur: 'windowBlur',
    copy: 'copyPaste',
    cut: 'copyPaste',
    paste: 'copyPaste',
    right_click: 'rightClick',
    print_screen: 'printScreen',
    devtools: 'devTools',
    forbidden_key: 'forbiddenKeys',
    fullscreen_exit: 'windowBlur',
    split_screen: 'windowBlur',
};

/**
 * Check if a cheat detection type is enabled in session config.
 * If cheatConfig is missing, empty, or has ALL values false (legacy sessions),
 * treat all types as enabled (backward-compatible default).
 */
const isCheatTypeEnabled = (session, configKey) => {
    if (!configKey) return false;
    const config = session?.cheatConfig;
    if (!config) return true;
    if (config[configKey] === true) return true;
    const allKeys = ['tabSwitch', 'windowBlur', 'copyPaste', 'rightClick', 'printScreen', 'devTools', 'forbiddenKeys'];
    const allFalse = allKeys.every(k => config[k] !== true);
    return allFalse;
};

/**
 * Return the list of violation eventTypes enabled for the given session.
 */
const getEnabledViolationTypes = (session) => (
    Object.keys(EVENT_CONFIG_KEY_MAP).filter(
        eventType => isCheatTypeEnabled(session, EVENT_CONFIG_KEY_MAP[eventType])
    )
);

/**
 * Resolve the effective maxCheatEvents quota for a session, preserving 0 (disabled).
 */
const getMaxCheatEvents = (session) => (
    session?.maxCheatEvents === undefined || session?.maxCheatEvents === null
        ? DEFAULT_MAX_CHEAT_EVENTS
        : session.maxCheatEvents
);

/**
 * Determine whether the current violation count meets or exceeds the suspension quota.
 */
const shouldSuspendForCount = (currentViolationCount, maxCheatEvents) => (
    maxCheatEvents > 0 && currentViolationCount >= maxCheatEvents
);

module.exports = {
    DEFAULT_MAX_CHEAT_EVENTS,
    EVENT_CONFIG_KEY_MAP,
    isCheatTypeEnabled,
    getEnabledViolationTypes,
    getMaxCheatEvents,
    shouldSuspendForCount,
};
