// Reading replies aloud through Chatterbox, piece by piece, while they are still being written.
//
// It uses what is already entered in SillyTavern's own TTS settings (server address, voice map,
// what to narrate, playback speed) and only replaces the part that queues and plays the audio.
// Everything that belongs to one reply hangs off one `session`. Swiping, sending, stopping,
// deleting or switching chat throws the session away: its audio stops, its request to the voice
// server is cancelled, and anything that still comes back for it is dropped.

import { ST } from './st.js';
import { settings, save } from './settings.js';
import { Chunker, speakable, parseRegex } from '../core/speech.js';

const PROVIDER = 'Chatterbox';
const DEFAULT_VOICE = '[Default Voice]';
const DISABLED_VOICE = 'disabled';
const VOICES_TTL_MS = 5 * 60 * 1000;
const FEED_EVERY_MS = 120;
// Roughly this many characters of speech should always be lined up (being made into audio, waiting,
// or still playing). Below it, the next complete sentence is sent at once, however short, so a slow
// model does not leave the voice silent while it finishes a paragraph. Above it, pieces are
// paragraph sized, which sounds better and costs fewer requests. 120 characters is about 8 seconds.
const LOW_WATER = 120;

// A mute switch anywhere in the page (another add-on's, a header button) is honoured through one
// shared flag and one event: localStorage.stVoiceMuted is '1' while muted, and 'st-voice-mute'
// fires on window with detail.muted whenever it changes.
const MUTE_KEY = 'stVoiceMuted';
const MUTE_EVENT = 'st-voice-mute';

let session = null;
let coming = null;      // { start }: a reply is being generated; `start` is where new text begins in it
let lastFeed = 0;
let voices = { endpoint: '', list: null, at: 0 };
let notify = () => { };
let muted = false;
const audio = new Audio();

function storedMute() {
    try {
        return localStorage.getItem(MUTE_KEY) === '1';
    } catch {
        return Boolean(globalThis.stVoiceMuted);
    }
}

/** The voice is switched on but told to keep quiet by a mute switch. */
export function voiceMuted() {
    return muted;
}

/**
 * Muting means quiet, now: the reply being read is cut off, its request to the voice server is
 * cancelled and nothing queued for it survives. Unmuting never picks that reply up again: the
 * voice comes back with the next reply that starts after it.
 */
function setMuted(on) {
    if (muted === Boolean(on)) return;
    muted = Boolean(on);
    coming = null;
    stopVoice();
    notify();
}

function tts() {
    return ST.extensionSettings.tts ?? {};
}

function provider() {
    return tts()[PROVIDER] ?? {};
}

function endpoint() {
    return String(provider().provider_endpoint ?? '').replace(/\/+$/, '');
}

/** Why the voice cannot run right now, or '' when it can. */
export function voiceProblem() {
    if (tts().currentProvider !== PROVIDER) return `SillyTavern's TTS is set to "${tts().currentProvider || 'nothing'}". This voice works with the Chatterbox provider only.`;
    if (!endpoint()) return 'No Chatterbox server address is entered in SillyTavern\'s TTS settings.';
    return '';
}

/** The voice has its own switch. It does not need the scene help (notes, read, fixes, memory) to be on. */
export function voiceOn() {
    return Boolean(settings().voice);
}

export function voiceSpeaking() {
    return Boolean(session);
}

/** The voice-map entry for a speaker, the way SillyTavern's TTS reads it. null = stay silent. */
function mappedVoice(name) {
    const map = provider().voiceMap ?? {};
    let entry = map[name];
    if (entry === undefined || entry === DEFAULT_VOICE) entry = map[DEFAULT_VOICE];
    if (!entry || entry === DISABLED_VOICE || entry === DEFAULT_VOICE) return null;
    return entry;
}

async function voiceList(signal) {
    const base = endpoint();
    if (voices.list && voices.endpoint === base && Date.now() - voices.at < VOICES_TTL_MS) return voices.list;
    const list = [];
    const predefined = await fetch(`${base}/get_predefined_voices`, { signal });
    if (!predefined.ok) throw new Error(`The Chatterbox server answered ${predefined.status} when asked for its voices.`);
    for (const v of await predefined.json()) list.push({ name: v.display_name, id: v.voice_id || v.filename });
    try {
        const reference = await fetch(`${base}/get_reference_files`, { signal });
        if (reference.ok) for (const file of await reference.json()) list.push({ name: `[Clone] ${file}`, id: `ref_${file}` });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
    }
    voices = { endpoint: base, list, at: Date.now() };
    return list;
}

async function voiceId(entry, signal) {
    const list = await voiceList(signal);
    const match = list.find(v => v.name === entry || v.id === entry);
    return match ? match.id : entry;
}

async function synthesize(text, id, signal) {
    const p = provider();
    const clone = String(id).startsWith('ref_');
    const body = {
        text,
        voice_mode: clone ? 'clone' : 'predefined',
        temperature: p.temperature ?? 0.8,
        exaggeration: p.exaggeration ?? 0.5,
        cfg_weight: p.cfg_weight ?? 0.5,
        seed: Number(p.seed) >= 0 ? Number(p.seed) : Math.floor(Math.random() * 2147483648),
        speed_factor: p.speed_factor ?? 1,
        language: p.language ?? 'en',
        split_text: p.split_text ?? true,
        chunk_size: p.chunk_size ?? 120,
        output_format: p.output_format ?? 'wav',
    };
    if (clone) body.reference_audio_filename = String(id).slice(4);
    else body.predefined_voice_id = id || p.predefined_voice;
    const response = await fetch(`${endpoint()}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
        body: JSON.stringify(body),
        signal,
    });
    if (!response.ok) throw new Error(`The Chatterbox server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.blob();
}

function cleaner(name) {
    const t = tts();
    const options = {
        skipCodeblocks: Boolean(t.skip_codeblocks),
        skipTags: Boolean(t.skip_tags),
        passAsterisks: Boolean(t.pass_asterisks),
        dialoguesOnly: Boolean(t.narrate_dialogues_only),
        quotedOnly: Boolean(t.narrate_quoted_only),
        regex: t.apply_regex && t.regex_pattern ? parseRegex(t.regex_pattern) : null,
        name,
        keepName: Boolean(ST.powerUser?.allow_name2_display),
    };
    return piece => speakable(ST.substituteParams(piece), options);
}

// ---------------- one reply's worth of speech ----------------

function begin(index, start) {
    stopVoice();
    const message = ST.chat[index];
    if (!message || message.is_user || message.is_system) return;
    const entry = mappedVoice(message.name);
    if (!entry) return;   // this speaker has no voice, or voices are switched off for them
    session = {
        index,
        entry,
        id: null,
        controller: new AbortController(),
        chunker: new Chunker({
            clean: cleaner(message.name),
            start,
            strict: Boolean(tts().narrate_dialogues_only || tts().narrate_quoted_only || tts().pass_asterisks),
        }),
        texts: [],
        clips: [],
        ahead: 0,
        ended: false,
        synthing: false,
        playing: false,
        release: null,
    };
    notify();
}

function feed(final) {
    const s = session;
    if (!s) return;
    const message = ST.chat[s.index];
    if (!message) return stopVoice();
    for (const piece of s.chunker.push(String(message.mes ?? ''), final, { eager: s.ahead < LOW_WATER })) {
        s.texts.push(piece);
        s.ahead += piece.length;
    }
    if (final) s.ended = true;
    synthLoop(s);
    settle(s);
}

/** One request to the voice server at a time, in order, so a swipe never has a pile of old requests ahead of it. */
async function synthLoop(s) {
    if (s.synthing) return;
    s.synthing = true;
    try {
        while (session === s && s.texts.length) {
            if (!s.id) s.id = await voiceId(s.entry, s.controller.signal);
            const text = s.texts.shift();
            const blob = await synthesize(text, s.id, s.controller.signal);
            if (session !== s) return;
            s.clips.push({ url: URL.createObjectURL(blob), chars: text.length });
            playLoop(s);
        }
    } catch (error) {
        if (session === s && error?.name !== 'AbortError') {
            stopVoice();
            toastr.error(String(error?.message || error), 'Goldfish Therapy voice', { timeOut: 10000 });
        }
    } finally {
        s.synthing = false;
        settle(s);
    }
}

async function playLoop(s) {
    if (s.playing) return;
    s.playing = true;
    try {
        while (session === s && s.clips.length) {
            const clip = s.clips.shift();
            try {
                await playClip(s, clip.url);
            } finally {
                URL.revokeObjectURL(clip.url);
                s.ahead = Math.max(0, s.ahead - clip.chars);
                // The line just spoken may have been the last one lined up: look for the next sentence now.
                if (session === s && !s.ended) feed(false);
            }
        }
    } finally {
        s.playing = false;
        settle(s);
    }
}

function playClip(s, url) {
    return new Promise(resolve => {
        const done = () => {
            audio.removeEventListener('ended', done);
            audio.removeEventListener('error', done);
            s.release = null;
            resolve();
        };
        s.release = done;
        audio.addEventListener('ended', done);
        audio.addEventListener('error', done);
        audio.src = url;
        audio.playbackRate = Number(tts().playback_rate) || 1;
        audio.play().catch(done);
    });
}

/** The reply is over and everything has been spoken: let go of the session. */
function settle(s) {
    if (session !== s) return;
    if (s.ended && !s.texts.length && !s.clips.length && !s.synthing && !s.playing) {
        session = null;
        notify();
    }
}

/** Silence, now. Safe to call at any time. */
export function stopVoice() {
    const s = session;
    if (!s) return;
    session = null;
    s.controller.abort();
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    for (const clip of s.clips) URL.revokeObjectURL(clip.url);
    s.clips.length = 0;
    s.texts.length = 0;
    s.release?.();
    notify();
}

// ---------------- SillyTavern's own auto-read ----------------

/** Two voices at once would be a mess, so SillyTavern's automatic reading is off while this one is on. */
function setStAutoRead(on) {
    const t = tts();
    if (Boolean(t.auto_generation) === on) return;
    const box = document.getElementById('tts_auto_generation');
    if (box instanceof HTMLInputElement) {
        box.click();   // SillyTavern's own handler updates and saves its setting
        if (box.checked !== on) box.checked = on;
    }
    if (Boolean(t.auto_generation) !== on) {
        t.auto_generation = on;
        ST.saveSettingsDebounced();
    }
}

export function applyVoiceSetting({ announce = false } = {}) {
    const s = settings();
    if (voiceOn() && !voiceProblem()) {
        if (tts().auto_generation) {
            setStAutoRead(false);
            s.voiceTookOverAutoRead = true;
            save();
            if (announce) toastr.info('SillyTavern\'s own automatic reading was switched off, so replies are not read twice. It comes back when you turn this voice off.', 'Goldfish Therapy voice', { timeOut: 9000 });
        }
    } else {
        stopVoice();
        if (s.voiceTookOverAutoRead) {
            setStAutoRead(true);
            s.voiceTookOverAutoRead = false;
            save();
        }
    }
}

// ---------------- wiring ----------------

export function initVoice({ onChange } = {}) {
    if (typeof onChange === 'function') notify = onChange;
    const E = ST.eventTypes;
    const on = (event, handler) => { if (event) ST.eventSource.on(event, handler); };
    const active = () => voiceOn() && !voiceProblem() && !muted;

    muted = storedMute();
    globalThis.addEventListener?.(MUTE_EVENT, event => setMuted(event?.detail?.muted ?? storedMute()));
    globalThis.addEventListener?.('storage', event => { if (event?.key === MUTE_KEY) setMuted(storedMute()); });

    on(E.GENERATION_STARTED, (type, _options, dryRun) => {
        if (dryRun || type === 'quiet' || type === 'impersonate') return;
        stopVoice();   // a new reply is on its way: whatever was being read is over
        coming = null;
        if (!active()) return;
        const last = ST.chat[ST.chat.length - 1];
        coming = { start: type === 'continue' && last && !last.is_user ? String(last.mes ?? '').length : 0 };
    });

    on(E.STREAM_TOKEN_RECEIVED, () => {
        if (!coming || !active()) return;
        const now = Date.now();
        if (now - lastFeed < FEED_EVERY_MS) return;
        lastFeed = now;
        const index = ST.chat.length - 1;
        if (!session) begin(index, coming.start);
        if (session?.index === index) feed(false);
    });

    const finish = () => {
        if (!coming || !active()) return;
        const index = ST.chat.length - 1;
        const start = coming.start;
        coming = null;
        if (!session) begin(index, start);
        if (session?.index === index) feed(true);
    };
    on(E.MESSAGE_RECEIVED, (_index, type) => { if (type !== 'first_message') finish(); });
    on(E.GENERATION_ENDED, finish);

    const silence = () => { coming = null; stopVoice(); };
    on(E.GENERATION_STOPPED, silence);
    on(E.MESSAGE_SWIPED, silence);
    on(E.MESSAGE_DELETED, silence);
    on(E.CHAT_CHANGED, silence);
    // SillyTavern announces a swipe only after its slide animation. Cut the voice on the click itself.
    document.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.closest('.swipe_left, .swipe_right')) silence();
    }, true);

    applyVoiceSetting();
}
