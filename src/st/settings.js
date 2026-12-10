// Settings, saved with the rest of SillyTavern's settings.

import { ST, MODULE } from './st.js';

export const DEFAULTS = Object.freeze({
    enabled: true,
    memoryOnly: false,      // only the long-term memory (and trimming old messages it covers): no scene notes, read, swipe notes or reply fixing
    model: 'claude-haiku-5-5',
    profileId: '',          // which saved Claude connection to borrow the key from ('' = the first Claude one)
    gateMode: 'local',      // 'local' = the local model decides when Claude is needed; 'always' = Claude sees every message
    timing: 'before',       // when a message is sent and Claude is needed: 'before' = wait for it, then write the reply; 'after' = start the reply at once, the fix and notes land meanwhile
    fixReplies: true,
    interval: 12,           // summarize once this many messages are old enough
    keepRecent: 6,          // the newest messages are never summarized
    memoryBudget: 6000,     // characters of chapter summaries shown to the local model; older chapters are merged to stay under it
    read: true,             // before each reply Claude says where the story stands, and the local model thinks on from that
    readWait: 20,           // seconds a reply may be held up waiting for the read before it is written without one
    swipeHelp: true,        // from the second swipe on, Claude reads the versions turned down and writes a note for the next try
    trimHistory: true,      // once the chat no longer fits, messages the memory covers are left out, as few as will make it fit
    voice: false,           // read replies aloud through Chatterbox, piece by piece, with SillyTavern's TTS settings
    voiceTookOverAutoRead: false,   // SillyTavern's own auto-read was on when the voice was switched on, and is to be restored
    settingsVersion: 0,
    depth: 1,               // where the scene notes sit, counted in messages from the end of the chat
    rebuildWindow: 30,      // how many recent messages Claude reads when it has no notes yet
    spend: { month: '', usd: 0, calls: 0, unpriced: 0 },
});

export function settings() {
    const all = ST.extensionSettings;
    if (!all[MODULE] || typeof all[MODULE] !== 'object') all[MODULE] = {};
    const s = all[MODULE];
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (s[key] === undefined) s[key] = structuredClone(value);
    }
    if (s.settingsVersion < 3) {
        // 0.3.0: the memory note no longer picks chapters per turn, so it can be given more room.
        if (s.memoryBudget === 2400) s.memoryBudget = DEFAULTS.memoryBudget;
        s.settingsVersion = 3;
    }
    if (s.settingsVersion < 5) {
        // 0.4.0: the read replaces the brief, and old messages are kept for as long as they fit.
        delete s.brief;
        delete s.overlap;
        s.settingsVersion = 5;
    }
    if (s.settingsVersion < 6) {
        // 0.5.1: the read with its lead measured 10 to 15 seconds on a live setup, so 12 threw half of them away.
        if (s.readWait === 12) s.readWait = DEFAULTS.readWait;
        s.settingsVersion = 6;
    }
    return s;
}

/** The numbers the turn logic needs, clamped to sane ranges. */
export function engineSettings() {
    const s = settings();
    const int = (value, fallback, min, max) => {
        const n = Math.round(Number(value));
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    // The memory sits at the top of every prompt. On a small context it is held to about a tenth of
    // the room (at about 3.2 characters a token), so it never crowds out the chat it stands in for.
    const context = Number(ST.maxContext) || 0;
    const memoryRoom = context > 0 ? Math.max(1200, Math.round(context * 0.35)) : Infinity;
    return {
        enabled: Boolean(s.enabled),
        memoryOnly: Boolean(s.memoryOnly),
        gateMode: s.gateMode === 'always' ? 'always' : 'local',
        timing: s.timing === 'after' ? 'after' : 'before',
        fixReplies: Boolean(s.fixReplies),
        interval: int(s.interval, DEFAULTS.interval, 4, 200),
        keepRecent: int(s.keepRecent, DEFAULTS.keepRecent, 2, 50),
        memoryBudget: Math.min(int(s.memoryBudget, DEFAULTS.memoryBudget, 400, 20000), memoryRoom),
        read: Boolean(s.read),
        swipeHelp: Boolean(s.swipeHelp),
        readWait: int(s.readWait, DEFAULTS.readWait, 2, 60) * 1000,
        trimHistory: Boolean(s.trimHistory),
        rebuildWindow: int(s.rebuildWindow, DEFAULTS.rebuildWindow, 4, 120),
    };
}

export function save() {
    ST.saveSettingsDebounced();
}

export function connectionProfiles() {
    return ST.extensionSettings?.connectionManager?.profiles ?? [];
}

/** The saved Claude connection whose key is used, if there is one. Without one, SillyTavern's active Claude key is used. */
export function claudeProfile() {
    const s = settings();
    const claude = connectionProfiles().filter(p => p.api === 'claude');
    return claude.find(p => p.id === s.profileId) ?? claude[0] ?? null;
}

// Dollars per million tokens [input, output]. Used only for the running estimate in the panel.
const PRICES = {
    'claude-haiku-5-5': [0.10, 0.50],
    'claude-haiku-4-5': [1.00, 5.00],
    'claude-sonnet-5-5': [2.00, 10.00],
    'claude-sonnet-5': [2.00, 10.00],
    'claude-opus-5-5': [4.00, 20.00],
};

export function recordSpend(model, inputTokens, outputTokens) {
    const s = settings();
    const month = new Date().toISOString().slice(0, 7);
    if (s.spend.month !== month) s.spend = { month, usd: 0, calls: 0, unpriced: 0 };
    s.spend.calls++;
    const price = PRICES[model];
    if (price) s.spend.usd += (inputTokens * price[0] + outputTokens * price[1]) / 1e6;
    else s.spend.unpriced = (s.spend.unpriced || 0) + 1;
    save();
}
