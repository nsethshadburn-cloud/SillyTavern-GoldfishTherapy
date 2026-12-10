// Wires the turn logic into SillyTavern: the hooks, the prompt notes, and what the user sees.

import { ST, MODULE } from './st.js';
import { settings, engineSettings, save, connectionProfiles, DEFAULTS } from './settings.js';
import { localGate, callClaude, expectChatPrompt, forgetChatPrompt, onCombinePrompts, onTextGenSettings, thinkingOpener, usesResponseLength } from './llm.js';
import { Engine } from '../core/engine.js';
import { normalizeMemory, renderMemory, emptyMemory } from '../core/memory.js';
import { renderSheet } from '../core/sheet.js';
import { applyEdits } from '../core/edits.js';
import { readAsThought, readAsNote } from '../core/read.js';
import * as readParts from '../core/read.js';
import { initVoice, applyVoiceSetting, voiceProblem, voiceSpeaking, stopVoice } from './voice.js';
// Read through the namespace, so a browser or proxy still holding last version's voice.js cannot
// stop the whole add-on from loading over one missing export.
import * as voice from './voice.js';

const SHEET_KEY = 'goldfish_therapy_sheet';
const MEMORY_KEY = 'goldfish_therapy_memory';
const READ_KEY = 'goldfish_therapy_read';
// Plenty for a thought and a reply; far below the sizes that leave no room for the chat.
const SANE_RESPONSE_LENGTH = 1500;
const NAME = 'Goldfish Therapy';

let engine;
const checkedMemory = new WeakSet();
// What went into the prompt being built: the read as the opening of the model's thinking (when its
// setup allows that), and the sizes of the notes, for working out how much chat fits.
let nextThought = '';
let injected = { sheet: '', memory: '', read: '' };

// ---------------- what the turn logic needs from SillyTavern ----------------

function memory() {
    const meta = ST.chatMetadata;
    if (!meta[MODULE] || !checkedMemory.has(meta[MODULE])) {
        meta[MODULE] = normalizeMemory(meta[MODULE]);
        checkedMemory.add(meta[MODULE]);
    }
    return meta[MODULE];
}

function cast() {
    const character = ST.character;
    const persona = String(ST.powerUser?.persona_description ?? '').trim();
    const parts = [];
    if (character?.description) parts.push(String(character.description).trim());
    if (character?.scenario) parts.push(`Scenario: ${String(character.scenario).trim()}`);
    if (persona) parts.push(`The player's character (${ST.userName}): ${persona.slice(0, 600)}`);
    return {
        charName: character?.name || ST.charName || 'the character',
        userName: ST.userName || 'the player',
        card: ST.substituteParams(parts.join('\n\n')),
    };
}

function inject(sheetText, memoryText, read, steer = null) {
    const depth = Math.max(0, Math.round(Number(settings().depth)) || 0);
    ST.setExtensionPrompt(SHEET_KEY, sheetText || '', ST.promptTypes.IN_CHAT, depth, false, ST.promptRoles.SYSTEM);
    ST.setExtensionPrompt(MEMORY_KEY, memoryText || '', ST.promptTypes.IN_PROMPT, 0, false, ST.promptRoles.SYSTEM);
    // The read opens the model's own thinking when its setup allows that (see thinkingOpener).
    // Otherwise it goes in as a note after the newest message, right before the model writes.
    // A swipe note goes with it, last, so it is the freshest thing the model reads.
    const steerText = steer ? readParts.swipeNoteText?.(steer) ?? '' : '';
    nextThought = (read || steerText) && thinkingOpener() ? readAsThought(read, cast().charName, steerText) : '';
    const note = nextThought ? '' : [readAsNote(read), steerText ? `[${steerText}]` : ''].filter(Boolean).join('\n');
    ST.setExtensionPrompt(READ_KEY, note, ST.promptTypes.IN_CHAT, 0, false, ST.promptRoles.SYSTEM);
    injected = { sheet: sheetText || '', memory: memoryText || '', read: [read, steerText].filter(Boolean).join('\n') };
}

/** Replace just the memory note, once it is known which old messages were left out. */
function injectMemory(memoryText) {
    ST.setExtensionPrompt(MEMORY_KEY, memoryText || '', ST.promptTypes.IN_PROMPT, 0, false, ST.promptRoles.SYSTEM);
    injected.memory = memoryText || '';
}

/**
 * Roughly how many tokens of chat the prompt has room for: the context SillyTavern allows, less
 * the system prompt, the card, the persona and our own notes, with some slack for what cannot be
 * seen from here (world info, other add-ons).
 */
function chatBudget(contextSize) {
    if (!(contextSize > 0)) return 0;
    const power = ST.powerUser ?? {};
    const character = ST.character ?? {};
    const system = power.sysprompt?.enabled ? [power.sysprompt.content, power.sysprompt.post_history] : [];
    const fixed = [...system, character.description, character.personality, character.scenario, character.mes_example,
        power.persona_description, injected.sheet, injected.memory, injected.read];
    const overhead = fixed.reduce((n, text) => n + String(text ?? '').length, 0) / 3.2 + 400;
    return Math.max(contextSize * 0.2, (contextSize - overhead) * 0.9);
}

// ---------------- Response Length ----------------
//
// SillyTavern takes Response Length out of the context before anything else. Set to most of the
// context, it leaves the model a few dozen messages to read, and nothing else can make up for that.

function responseLengthProblem() {
    const reserve = ST.responseLength;
    const context = ST.maxContext;
    if (!usesResponseLength() || !context || reserve / context <= 0.4) return '';
    return `Your Response Length is ${reserve} of a ${context}-token context. That much is held back for the reply, so the card, the notes and the whole chat have to fit in the ${context - reserve} tokens that are left, and the model reads only the last few messages.`;
}

function fixResponseLength() {
    const slider = $('#amount_gen');
    if (!slider.length) {
        toastr.info('Lower Response Length yourself, in the AI Response Configuration panel.', NAME);
        return;
    }
    slider.val(SANE_RESPONSE_LENGTH).trigger('input');
    toastr.success(`Response Length is now ${ST.responseLength}. The model can read far more of the chat from the next reply on.`, NAME);
    refreshPanel();
}

let warnedAboutLength = false;

/** Once per session, when a reply is about to be written with almost no room for the chat. */
function warnAboutResponseLength() {
    const problem = responseLengthProblem();
    if (!problem || warnedAboutLength) return;
    warnedAboutLength = true;
    toastr.warning(`${problem} Click here to set it to ${SANE_RESPONSE_LENGTH}.`, NAME, { timeOut: 30000, extendedTimeOut: 15000, onclick: fixResponseLength });
}

/** Shows a small "stop the voice" button on the message box while a reply is being read. */
function refreshVoiceButton() {
    let button = document.getElementById('gft_voice_stop');
    if (!button) {
        const host = document.getElementById('gft_status') ?? ensureStatusElement();
        button = document.createElement('div');
        button.id = 'gft_voice_stop';
        button.className = 'fa-solid fa-volume-xmark';
        button.title = 'Stop reading this reply aloud';
        button.addEventListener('click', () => stopVoice());
        host.appendChild(button);
    }
    button.classList.toggle('gft-show', voiceSpeaking());
}

function ensureStatusElement() {
    let el = document.getElementById('gft_status');
    if (!el) {
        el = document.createElement('div');
        el.id = 'gft_status';
        el.appendChild(document.createElement('span'));
        (document.getElementById('form_sheld') ?? document.body).prepend(el);
    }
    return el;
}

async function persist(index, { rerender, save: saveNow }) {
    const message = ST.chat[index];
    if (!message) return;
    ST.syncMesToSwipe(index);
    if (rerender) {
        ST.updateMessageBlock(index, message);
        glow(index);
    }
    // While a reply is being written, SillyTavern saves the chat itself when the reply is done.
    if (saveNow && !ST.isBusy) await ST.saveChat();
    refreshBadges();
}

/** A soft pulse on a reply whose text was just fixed, so the change does not look like a glitch. */
function glow(index) {
    const el = document.querySelector(`#chat .mes[mesid="${index}"]`);
    if (!el) return;
    el.classList.remove('gft-glow');
    void el.offsetWidth;
    el.classList.add('gft-glow');
    setTimeout(() => el.classList.remove('gft-glow'), 2200);
}

/**
 * SillyTavern hands add-ons copies of the messages for the prompt it is about to build, made before
 * our hook runs. A reply fixed inside the hook has to be fixed in its copy too, or the model would
 * still be shown the unfixed text this turn.
 */
function patchPromptCopies(copies, fixes) {
    if (!Array.isArray(copies)) return;
    for (const fix of fixes) {
        const source = ST.chat[fix.index];
        if (!source) continue;
        let copy = null;
        for (let i = copies.length - 1; i >= 0 && !copy; i--) {
            const c = copies[i];
            if (!c || c.is_user) continue;
            if ((c.extra && c.extra === source.extra) || (c.send_date === source.send_date && c.name === source.name)) copy = c;
        }
        if (!copy) {
            console.warn(`[${NAME}] the fixed reply was not found among the prompt messages; this one prompt uses the unfixed text`);
            continue;
        }
        copy.mes = copy.mes === fix.original ? fix.text : applyEdits(copy.mes, fix.edits).text;
    }
}

/**
 * Leave out of this prompt the old messages up to `cutoff`, which the memory covers. `copies` is
 * SillyTavern's list of the chat's non-hidden messages (without the last one during a swipe).
 */
function trimPromptCopies(copies, cutoff, kind) {
    if (!Array.isArray(copies) || cutoff < 0) return 0;
    let keep = 0;
    for (let i = cutoff + 1; i < ST.chat.length; i++) if (!ST.chat[i]?.is_system) keep++;
    if (kind === 'swipe') keep--;
    const drop = copies.length - keep;
    if (drop <= 0 || keep <= 0) return 0;
    copies.splice(0, drop);
    return drop;
}

// ---------------- the activity line ----------------
//
// A hairline of light on the top edge of the message box: it sweeps while something is being
// worked out and fades when it is done. No text. What it last did is written in the panel.
// A failure also raises SillyTavern's own red notice, because a failure must not go unseen.

let statusTimer = null;
let lastStatus = null;

function status(text, kind) {
    const el = ensureStatusElement();
    el.dataset.kind = kind;
    el.classList.add('gft-show');
    clearTimeout(statusTimer);
    if (kind !== 'busy') statusTimer = setTimeout(() => el.classList.remove('gft-show'), kind === 'error' ? 6000 : 700);
    if (kind === 'error') toastr.error(text, NAME, { timeOut: 12000 });
    if (kind === 'warn') console.warn(`[${NAME}] ${text}`);
    lastStatus = { text, kind, at: new Date() };
    if (kind !== 'busy') refreshPanel();
    else refreshLast();
}

function refreshLast() {
    const el = document.getElementById('gft_last');
    if (!el) return;
    if (!lastStatus) {
        el.textContent = '';
        return;
    }
    const time = lastStatus.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    el.textContent = `Last activity (${time}): ${lastStatus.text}`;
    el.dataset.kind = lastStatus.kind;
}

// ---------------- the "fixed" badge on edited replies ----------------

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function refreshBadges() {
    for (const el of document.querySelectorAll('#chat .mes')) {
        const index = Number(el.getAttribute('mesid'));
        const edited = ST.chat[index]?.extra?.goldfish?.edited;
        const badge = el.querySelector('.gft-badge');
        if (edited && !badge) {
            const b = document.createElement('span');
            b.className = 'gft-badge';
            b.title = 'Goldfish Therapy fixed a continuity slip in this reply. Click to see what changed.';
            b.textContent = '✂ fixed';
            (el.querySelector('.ch_name') ?? el.querySelector('.mes_block') ?? el).appendChild(b);
        } else if (!edited && badge) {
            badge.remove();
        }
    }
}

async function showEdits(index) {
    const edited = ST.chat[index]?.extra?.goldfish?.edited;
    if (!edited) return;
    const rows = edited.edits.map(e => `
        <div class="gft-edit">
            <div><b>Was:</b> <span class="gft-was">${escapeHtml(e.find)}</span></div>
            <div><b>Now:</b> ${e.replace ? `<span class="gft-now">${escapeHtml(e.replace)}</span>` : '<i>(removed)</i>'}</div>
            ${e.why ? `<div class="gft-why">${escapeHtml(e.why)}</div>` : ''}
        </div>`).join('');
    const html = `<div class="gft-popup"><h3>What Goldfish Therapy changed</h3>${rows}</div>`;
    const RESTORE = 2;
    const result = await ST.callGenericPopup(html, ST.POPUP_TYPE.TEXT, '', {
        okButton: 'Keep the fix',
        customButtons: [{ text: 'Put the original back', result: RESTORE }],
        wide: true,
        allowVerticalScrolling: true,
    });
    if (result === RESTORE && await engine.restore(index)) {
        toastr.info('The reply is back the way it was written.', NAME);
    }
}

// ---------------- settings panel ----------------

const PANEL = `
<div id="gft_panel" class="gft-panel">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>🐟 Goldfish Therapy</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <label class="checkbox_label" title="Reads each reply aloud through Chatterbox while it is still being written, starting with the first sentence. Swiping, sending, stopping or deleting silences it at once. Works on its own: the scene help below does not have to be on. Uses the server, voices and narration options already entered in SillyTavern's TTS settings.">
        <input type="checkbox" id="gft_voice"><span>Read replies aloud (Chatterbox)</span>
      </label>
      <div id="gft_voice_note" class="gft-spend"></div>
      <label class="checkbox_label" title="Everything else this add-on does: scene notes, the read, reply fixing and memory. This is the part that asks Claude and adds to the prompt. The voice works with or without it.">
        <input type="checkbox" id="gft_enabled"><span>Help the model with the scene (notes, read, reply fixing, memory)</span>
      </label>
      <div id="gft_mode_note" class="gft-spend"></div>
      <div id="gft_scene">
      <div id="gft_warning" class="gft-warning"><span id="gft_warning_text"></span>
        <div class="menu_button gft-btn" id="gft_fix_length">Set Response Length to ${SANE_RESPONSE_LENGTH}</div>
      </div>

      <label class="checkbox_label" title="Only the long-term memory: every so many messages Claude writes a short chapter of what happened and a list of lasting facts, and the model reads them at the top of the prompt. Once the chat is too long to fit, the old messages the memory covers are left out a chapter at a time. No scene notes, no read, no swipe notes, no local check, and no reply is ever changed.">
        <input type="checkbox" id="gft_memory_only"><span>Memory only (no scene notes, read or reply fixing)</span>
      </label>

      <div id="gft_full">
      <label for="gft_gate">When to ask Claude</label>
      <select id="gft_gate" class="text_pole">
        <option value="local">Only when the local model says something physical happened (fast, cheaper)</option>
        <option value="always">On every message (most thorough)</option>
      </select>

      <label for="gft_timing" title="Nothing is touched while a reply is fresh. When you send your next message, the reply before it is checked and the notes are brought up to date.">When you send a message and Claude is needed</label>
      <select id="gft_timing" class="text_pole">
        <option value="before">Wait for Claude, then write the reply (most accurate, adds a few seconds)</option>
        <option value="after">Start the reply right away (no wait; the fix and the notes land while it is being written, so they help from the next turn on)</option>
      </select>

      <label class="checkbox_label" title="When a reply contradicts the scene notes or makes something up, Claude edits just that part. The original is kept and can be put back.">
        <input type="checkbox" id="gft_fix"><span>Fix continuity slips in replies</span>
      </label>

      <label class="checkbox_label" title="Before each reply Claude writes where the story stands, who she is by now after everything that has happened, and three different things she could do next. The local model starts its thinking from that, picks one or something better, and writes every word of the reply.">
        <input type="checkbox" id="gft_read"><span>Read the scene for the model before each reply</span>
      </label>
      <label class="checkbox_label" title="The first swipe is a plain reroll. From the second swipe on, Claude reads the versions you turned down, works out what they got wrong, and gives the model a short note for the next try only.">
        <input type="checkbox" id="gft_swipe"><span>From the second swipe on, Claude steers the next try</span>
      </label>
      </div>
      <label class="checkbox_label" title="Only once a chat is too long to fit: the oldest messages that the memory already covers are left out, as few as will make the rest fit. While the whole chat fits, the model reads all of it.">
        <input type="checkbox" id="gft_trim"><span>Let the memory stand in for old messages</span>
      </label>
      <div class="gft-row">
        <div><label for="gft_model">Claude model</label><input id="gft_model" class="text_pole" type="text" placeholder="${DEFAULTS.model}"></div>
        <div id="gft_profile_wrap"><label for="gft_profile">Claude connection (for the key)</label><select id="gft_profile" class="text_pole"></select></div>
      </div>
      <div class="gft-row">
        <div><label for="gft_interval" title="Once this many messages have scrolled past the newest few, Claude writes a memory of them.">Write a memory every N messages</label><input id="gft_interval" class="text_pole" type="number" min="4" max="200"></div>
        <div id="gft_depth_wrap"><label for="gft_depth" title="Where the scene notes sit in the prompt, counted in messages from the end. 1 = just before the newest message.">Scene notes depth</label><input id="gft_depth" class="text_pole" type="number" min="0" max="10"></div>
      </div>

      <div id="gft_full_boxes">
      <h4>Scene notes right now</h4>
      <pre id="gft_sheet" class="gft-box"></pre>
      <div id="gft_pending" class="gft-spend"></div>
      <div class="gft-row">
        <input id="gft_correction" class="text_pole" type="text" placeholder="Wrong? Say what is true, e.g. she is not tied up any more">
        <div class="menu_button gft-btn" id="gft_correct">Correct</div>
      </div>
      <div class="gft-row">
        <div class="menu_button gft-btn" id="gft_rebuild" title="Throw the notes away and work them out again from the recent messages.">Rebuild from the chat</div>
      </div>

      <h4>Where the story stands</h4>
      <pre id="gft_read_text" class="gft-box"></pre>
      </div>

      <h4>Memory of this chat</h4>
      <pre id="gft_memory" class="gft-box"></pre>
      <div class="gft-row">
        <div class="menu_button gft-btn" id="gft_summarize" title="Write a memory of everything except the newest few messages now.">Write memory now</div>
        <div class="menu_button gft-btn" id="gft_forget" title="Delete this chat's memory. The chat itself is not touched.">Forget this chat's memory</div>
      </div>

      <div id="gft_last" class="gft-spend"></div>
      <div id="gft_spend" class="gft-spend"></div>
      </div>
    </div>
  </div>
</div>`;

function refreshPanel() {
    if (!document.getElementById('gft_panel') || !engine) return;
    const s = settings();
    const last = ST.chat.length - 1;
    const sheet = last >= 0 ? engine.sheetAt(last) : null;
    $('#gft_sheet').text(sheet ? renderSheet(sheet) : 'No notes yet. They are written when the next message is sent.');
    const fresh = last > 0 && engine.unchecked(ST.chat[last]);
    $('#gft_pending').text(fresh && sheet ? 'The newest reply is not counted yet. It is checked and added when you send your next message.' : '');
    let read = '';
    let steer = null;
    for (let i = last; i >= 0 && i >= last - 2 && !read; i--) {
        read = ST.chat[i]?.extra?.goldfish?.read ?? '';
        steer = ST.chat[i]?.extra?.goldfish?.swipeNote ?? null;
    }
    const steerLine = steer?.note ? `\n\nNote for the swipes (after ${steer.count} turned down): ${steer.why ? `${steer.why} ` : ''}${steer.note}` : '';
    $('#gft_read_text').text(read ? read + steerLine : (s.read ? 'Nothing yet. Claude writes it when you send your next message, and the model thinks on from it.' : 'Switched off.'));
    refreshLast();
    const problem = s.voice ? voiceProblem() : '';
    const hushed = s.voice && voice.voiceMuted?.() ? 'The voice is muted by the mute switch. It reads again from the next reply after you unmute. ' : '';
    $('#gft_voice_note').text(problem || hushed || (s.voice ? 'Using the Chatterbox server, voices and narration options from SillyTavern\'s TTS settings. SillyTavern\'s own automatic reading is off while this is on.' : ''));
    const mem = memory();
    $('#gft_memory').text(renderMemory(mem, '', 1e9) || 'Nothing yet. The first memory is written once the chat is long enough.');

    // With the scene help off there is nothing to show for it: the panel is the voice switch and one line.
    $('#gft_scene').toggle(Boolean(s.enabled));
    $('#gft_full, #gft_full_boxes, #gft_depth_wrap').toggle(!s.memoryOnly);
    $('#gft_mode_note').text(s.enabled ? (s.memoryOnly
        ? 'Memory only. Every so many messages Claude writes a short memory of the older ones, and the model reads it at the top of the prompt. Nothing else is added and no reply is changed.'
        : '') : (s.voice
        ? 'Voice only. Nothing is sent to Claude, nothing is added to the prompt and no reply is edited.'
        : 'Everything is off.'));

    const lengthProblem = responseLengthProblem();
    $('#gft_warning_text').text(lengthProblem);
    $('#gft_warning').toggle(Boolean(lengthProblem));

    const spend = s.spend;
    const month = new Date().toISOString().slice(0, 7);
    const live = spend.month === month ? spend : { usd: 0, calls: 0, unpriced: 0 };
    const cost = live.usd < 0.01 && live.usd > 0 ? 'under $0.01' : `about $${live.usd.toFixed(2)}`;
    $('#gft_spend').text(`Claude this month: ${live.calls} call${live.calls === 1 ? '' : 's'}, ${cost}${live.unpriced ? ' (some calls used a model with no known price)' : ''}. An estimate; your Anthropic console has the real figure.`);
}

function buildPanel() {
    $('#extensions_settings2').append(PANEL);
    const s = settings();
    $('#gft_enabled').prop('checked', s.enabled).on('change', function () {
        s.enabled = this.checked;
        if (!s.enabled) inject('', '', '');
        save();
        applyVoiceSetting();
        refreshPanel();
    });
    $('#gft_memory_only').prop('checked', s.memoryOnly).on('change', function () {
        s.memoryOnly = this.checked;
        // Notes and a read from before the switch must not ride along into the next prompt.
        if (s.memoryOnly) inject('', '', '');
        save();
        refreshPanel();
    });
    $('#gft_read').prop('checked', s.read).on('change', function () { s.read = this.checked; save(); refreshPanel(); });
    $('#gft_swipe').prop('checked', s.swipeHelp).on('change', function () { s.swipeHelp = this.checked; save(); });
    $('#gft_fix_length').on('click', fixResponseLength);
    $('#gft_trim').prop('checked', s.trimHistory).on('change', function () { s.trimHistory = this.checked; save(); });
    $('#gft_voice').prop('checked', s.voice).on('change', function () {
        s.voice = this.checked;
        save();
        applyVoiceSetting({ announce: true });
        refreshPanel();
    });
    $('#gft_gate').val(s.gateMode).on('change', function () { s.gateMode = this.value; save(); });
    $('#gft_timing').val(s.timing).on('change', function () { s.timing = this.value; save(); });
    $('#gft_fix').prop('checked', s.fixReplies).on('change', function () { s.fixReplies = this.checked; save(); });
    $('#gft_model').val(s.model).on('input', function () { s.model = this.value.trim(); save(); });
    $('#gft_interval').val(s.interval).on('input', function () { s.interval = Number(this.value) || DEFAULTS.interval; save(); });
    $('#gft_depth').val(s.depth).on('input', function () { s.depth = Number(this.value) || 0; save(); });

    const claude = connectionProfiles().filter(p => p.api === 'claude');
    const select = $('#gft_profile');
    select.append('<option value="">First saved Claude connection</option>');
    for (const p of claude) select.append($('<option>').val(p.id).text(p.name));
    select.val(s.profileId).on('change', function () { s.profileId = this.value; save(); });
    if (claude.length < 2) $('#gft_profile_wrap').hide();

    const guard = fn => async () => {
        try {
            await fn();
        } catch (error) {
            status(String(error?.message || error), 'error');
        }
        refreshPanel();
    };
    $('#gft_correct').on('click', guard(async () => {
        const note = String($('#gft_correction').val()).trim();
        if (!note) return;
        await engine.correct(note);
        $('#gft_correction').val('');
    }));
    $('#gft_rebuild').on('click', guard(() => engine.rebuild()));
    $('#gft_summarize').on('click', guard(async () => {
        const made = await engine.summarizeNow();
        if (!made) toastr.info('Nothing old enough to summarize yet.', NAME);
    }));
    $('#gft_forget').on('click', guard(async () => {
        ST.chatMetadata[MODULE] = emptyMemory();
        ST.saveMetadataDebounced();
        toastr.info('This chat\'s memory was cleared.', NAME);
    }));
    refreshPanel();
}

// ---------------- saving the memory ----------------
//
// The memory is written in the background and is often ready while a reply is still streaming.
// Saving it there and then made SillyTavern upload the whole chat, half-written reply included,
// in the middle of the stream. On a phone that upload competes with the reply and with the calls
// SillyTavern makes to finish it. So while a reply is being written the save waits: SillyTavern
// saves the chat itself when the reply is done, and the memory goes with it.

let memoryUnsaved = false;

async function saveMemory() {
    if (ST.isBusy) {
        memoryUnsaved = true;
        return;
    }
    ST.saveMetadataDebounced();
}

function saveMemoryLater() {
    if (!memoryUnsaved) return;
    setTimeout(() => {
        if (!memoryUnsaved || ST.isBusy) return;
        memoryUnsaved = false;
        ST.saveMetadataDebounced();
    }, 4000);
}

// ---------------- start ----------------

export async function start() {
    engine = new Engine({
        chat: () => ST.chat,
        chatId: () => ST.chatId,
        settings: engineSettings,
        cast,
        gate: localGate,
        claude: callClaude,
        inject,
        persist,
        memory,
        saveMemory,
        status,
    });

    // Runs inside SillyTavern's Generate, just before the prompt is put together.
    globalThis.goldfishTherapyInterceptor = async function (_chat, _contextSize, _abort, type) {
        const kind = type || 'normal';
        const real = kind !== 'quiet' && kind !== 'impersonate';
        nextThought = '';
        try {
            if (real && engineSettings().enabled) warnAboutResponseLength();
            const { fixes } = await engine.beforeGenerate(kind);
            patchPromptCopies(_chat, fixes);
            if (real) {
                // The room for the chat is worked out with the memory as injected. The one that
                // replaces it is held to the same budget, and the cut leaves slack, so the chat still fits.
                const cut = engine.historyCutoff(chatBudget(Number(_contextSize) || 0));
                trimPromptCopies(_chat, cut, kind);
                const memoryText = engine.memoryAfterCut?.(cut);
                if (typeof memoryText === 'string') injectMemory(memoryText);
            }
        } catch (error) {
            console.error(`[${NAME}] before-generate hook failed`, error);
        }
        if (engineSettings().enabled && real) {
            expectChatPrompt((kind === 'swipe' || kind === 'continue') ? ST.chat.length - 1 : ST.chat.length, nextThought);
        }
        nextThought = '';
    };

    const on = (event, handler) => ST.eventSource.on(event, handler);
    const E = ST.eventTypes;
    on(E.GENERATE_AFTER_COMBINE_PROMPTS, onCombinePrompts);
    on(E.TEXT_COMPLETION_SETTINGS_READY, onTextGenSettings);
    // A fresh reply is left alone: it is only looked at once the player sends the next message.
    on(E.MESSAGE_RECEIVED, () => setTimeout(refreshAll, 50));
    on(E.GENERATION_ENDED, saveMemoryLater);
    on(E.GENERATION_STOPPED, saveMemoryLater);
    on(E.MESSAGE_EDITED, index => engine.onEdited(Number(index)).then(refreshAll));
    on(E.MESSAGE_DELETED, length => engine.onDeleted(Number(length)).then(refreshAll));
    on(E.CHAT_CHANGED, () => {
        forgetChatPrompt();
        inject('', '', '');
        refreshAll();
    });
    initVoice({ onChange: refreshVoiceButton });
    for (const event of [E.CHARACTER_MESSAGE_RENDERED, E.USER_MESSAGE_RENDERED, E.MESSAGE_SWIPED, E.MORE_MESSAGES_LOADED]) {
        on(event, () => setTimeout(refreshBadges, 50));
    }

    $(document).on('click', '.gft-badge', function (event) {
        event.stopPropagation();
        const index = Number($(this).closest('.mes').attr('mesid'));
        showEdits(index).catch(error => status(String(error?.message || error), 'error'));
    });

    buildPanel();
    refreshBadges();
    console.log(`[${NAME}] ready`);
}

function refreshAll() {
    refreshBadges();
    refreshPanel();
}
