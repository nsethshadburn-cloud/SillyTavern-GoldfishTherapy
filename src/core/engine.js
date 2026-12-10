// The turn logic, with no SillyTavern in it: everything it touches comes in through `deps`,
// so the same code runs in the browser and in the tests.
//
// A sheet stored on a message is the state of the scene AFTER that message.
//
// Nothing happens when a reply arrives. The player may read it, swipe it, edit it or delete it.
// A reply counts as accepted the moment the player moves on (sends the next message), and only
// then is it checked, fixed if needed, and counted in the notes and the memory.
//
// deps = {
//   chat():            the live message array
//   chatId():          changes when the user opens another chat
//   settings():        { enabled, memoryOnly, gateMode: 'local'|'always', timing: 'before'|'after', fixReplies, read, swipeHelp, readWait, trimHistory, interval, keepRecent, memoryBudget, rebuildWindow }
//   cast():            { charName, userName, card }
//   gate(index):       Promise<boolean>  the local model's one-word check on one message
//   claude({system, user, label}): Promise<string>
//   inject(sheetText, memoryText, read, steer): put the notes, the read and a swipe note ({why, note, count} or null) into the next prompt
//   persist(index, {rerender, save}): Promise  after a message's text or data changed
//   memory():          the chat's memory object (mutable)
//   saveMemory():      Promise
//   status(text, kind) kind = 'busy' | 'ok' | 'warn' | 'error'
// }

import { extractJson } from './json.js';
import { normalizeSheet, renderSheet, renderStanding } from './sheet.js';
import { applyEdits } from './edits.js';
import { dueRange, dropFrom, renderMemory } from './memory.js';
import { buildAdvance, buildCheck, buildRead, buildSummarize } from './prompts.js';
import { cleanRead, composeRead, messageTokens } from './read.js';
// Newer parts are read through the namespace: the server's proxy tells browsers to keep these files
// for hours, and one old file without a new export would otherwise stop the whole add-on loading.
import * as prompts from './prompts.js';
import * as readParts from './read.js';

const CHECK_CONTEXT = 6;
const ADVANCE_CONTEXT = 4;
// How many messages Claude reads to say where the story stands.
const READ_CONTEXT = 14;
// The first swipe is a plain reroll. From this many versions turned down on, Claude reads them
// and writes a note for the next try.
const SWIPE_NOTE_AFTER = 2;
const SWIPE_CONTEXT = 10;
// When the chat no longer fits, old messages are cut so that what is left fills this share of the
// room. The rest is room to grow, so the cut stays put for many turns.
const HISTORY_FILL = 0.85;
const MAX_CHAPTERS_PER_PASS = 5;
// More new messages than this at once (a chat opened half way, a failed turn) go straight to Claude.
const MAX_GATED = 3;
// Notes and reads this many messages back are never looked at again. SillyTavern uploads the whole
// chat on every save, so they are let go instead of riding along forever.
const KEEP_NOTES = 40;

const DECLINED = 'It may have declined this message.';

function reason(error) {
    return String(error?.message || error || 'unknown error').replace(/\s+/g, ' ').slice(0, 300);
}

export class Engine {
    constructor(deps) {
        // The last thing said about what is going on, so the read can add to it instead of hiding it.
        this.said = null;
        this.deps = { ...deps, status: (text, kind) => { this.said = { text, kind }; deps.status(text, kind); } };
        this.lock = Promise.resolve();
        this.memLock = Promise.resolve();
        this.fixes = [];
    }

    // ---------- per-message data ----------

    data(message) {
        return message?.extra?.goldfish ?? null;
    }

    setData(message, patch) {
        message.extra ??= {};
        message.extra.goldfish = { ...(message.extra.goldfish ?? {}), ...patch };
    }

    clearData(message, ...keys) {
        const d = this.data(message);
        if (!d) return;
        for (const key of keys) delete d[key];
    }

    /** A reply from the model that has not been looked over yet. */
    unchecked(message) {
        return Boolean(message) && !message.is_user && !message.is_system && !this.data(message)?.checked;
    }

    /** The last message that counts as accepted: a newest reply nobody has moved on from is left out. */
    acceptedEnd() {
        const chat = this.deps.chat();
        const last = chat.length - 1;
        return last > 0 && this.unchecked(chat[last]) ? last - 1 : last;
    }

    /** The newest sheet at or before `index`, or null. */
    sheetAt(index) {
        const chat = this.deps.chat();
        for (let i = Math.min(index, chat.length - 1); i >= 0; i--) {
            const sheet = this.data(chat[i])?.sheet;
            if (sheet) return sheet;
        }
        return null;
    }

    /** Messages from..to as transcript entries (system messages and empty ones left out). */
    list(from, to) {
        const chat = this.deps.chat();
        const out = [];
        for (let i = Math.max(0, from); i <= Math.min(to, chat.length - 1); i++) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            const text = String(m.mes ?? '').trim();
            if (text) out.push({ index: i, name: m.name || (m.is_user ? 'Player' : 'Character'), isUser: Boolean(m.is_user), text });
        }
        return out;
    }

    /** One job at a time, in order. */
    exclusive(fn) {
        const run = this.lock.then(() => fn());
        this.lock = run.catch(() => { });
        return run;
    }

    // ---------- the sheet ----------

    /** Ask Claude for the sheet after messages from..to, starting from `prev` (or from nothing). */
    async advance(prev, from, to, correction = '') {
        const messages = this.list(from, to);
        if (!messages.length && !correction) return prev;
        const context = prev ? this.list(from - ADVANCE_CONTEXT, from - 1) : [];
        const prompt = buildAdvance({ cast: this.deps.cast(), sheet: prev, context, messages, correction, story: this.story() });
        const out = extractJson(await this.deps.claude({ ...prompt, label: 'scene notes' }));
        const sheet = normalizeSheet(out?.sheet ?? out);
        if (!sheet) throw new Error(`Claude did not return usable scene notes. ${DECLINED}`);
        return sheet;
    }

    /** What the long-term memory holds, for Claude's own background when it writes notes or checks a reply. */
    story() {
        const memory = this.deps.memory();
        return { facts: memory.facts.slice(0, 24), chapters: memory.chapters.slice(-3).map(c => c.summary) };
    }

    /**
     * Work out what it takes to bring everything up to message `through` into the record.
     * The cheap part happens here: the local model's one-word checks. Returns { sheet } when that
     * settled it, or { job } when Claude is needed; job() does the work and returns the sheet.
     */
    async triage(through) {
        const chat = this.deps.chat();
        if (through < 0 || through >= chat.length) return { sheet: null };
        const s = this.deps.settings();
        let known = through;
        while (known >= 0 && !this.data(chat[known])?.sheet) known--;
        if (known === through) return { sheet: this.data(chat[through]).sheet };
        const prev = known >= 0 ? this.data(chat[known]).sheet : null;
        const pending = this.list(known + 1, through);
        if (!pending.length) return { sheet: prev };

        const replies = pending.filter(m => !m.isUser && this.unchecked(chat[m.index]));
        const accept = () => { for (const m of replies) this.setData(chat[m.index], { checked: true }); };

        if (!prev) {
            // No notes yet, so nothing to check a reply against: start the record.
            return {
                job: async () => {
                    const guard = this.guard(through);
                    this.deps.status('Writing the scene notes…', 'busy');
                    const sheet = await this.advance(null, Math.max(0, through - s.rebuildWindow + 1), through);
                    if (guard.gone()) return null;
                    this.setData(chat[through], { sheet, gate: 'yes' });
                    accept();
                    this.deps.status('Scene notes written', 'ok');
                    return sheet;
                },
            };
        }

        const reply = s.fixReplies ? replies[0] ?? null : null;
        let check = Boolean(reply);
        if (s.gateMode === 'local' && pending.length <= MAX_GATED) {
            const ask = async m => {
                try {
                    return await this.deps.gate(m.index);
                } catch (error) {
                    console.warn('[Goldfish Therapy] local check failed, asking Claude instead:', reason(error));
                    return true;
                }
            };
            if (reply) check = await ask(reply);
            let physical = check;
            if (!physical) {
                for (const m of pending) {
                    if (m === reply) continue;
                    if (await ask(m)) { physical = true; break; }
                }
            }
            if (!physical) {
                this.setData(chat[through], { sheet: prev, gate: 'no' });
                accept();
                return { sheet: prev };
            }
        }

        return {
            job: () => (check
                ? this.checkAndAdvance(prev, known, reply, through, accept)
                : this.advanceThrough(prev, known, through, accept)),
        };
    }

    /** Tells a job that the chat moved on under it while Claude was answering. */
    guard(through, replyIndex = -1) {
        const chat = this.deps.chat();
        const chatId = this.deps.chatId();
        const target = chat[through];
        const reply = replyIndex >= 0 ? chat[replyIndex] : null;
        const text = reply?.mes;
        const swipe = reply?.swipe_id;
        return {
            gone: () => this.deps.chatId() !== chatId || this.deps.chat()[through] !== target
                || (reply !== null && (this.deps.chat()[replyIndex] !== reply || reply.mes !== text || reply.swipe_id !== swipe)),
        };
    }

    async advanceThrough(prev, known, through, accept) {
        const chat = this.deps.chat();
        const guard = this.guard(through);
        this.deps.status('Updating the scene notes…', 'busy');
        const sheet = await this.advance(prev, known + 1, through);
        if (guard.gone()) return null;
        this.setData(chat[through], { sheet, gate: 'yes' });
        accept();
        this.deps.status('Scene notes updated', 'ok');
        return sheet;
    }

    /**
     * One Claude call: check the accepted reply, fix it if needed, and bring the notes up to date
     * with it and with whatever followed it (normally the player's new message).
     */
    async checkAndAdvance(prev, known, reply, through, accept) {
        const chat = this.deps.chat();
        const message = chat[reply.index];
        const text = message.mes;
        const guard = this.guard(through, reply.index);
        let sheet = prev;
        if (this.list(known + 1, reply.index - 1).length) {
            // Rare: something before the reply was never counted (a failed turn). Count it first.
            this.deps.status('Updating the scene notes…', 'busy');
            sheet = await this.advance(prev, known + 1, reply.index - 1);
            if (guard.gone()) return null;
            this.setData(chat[reply.index - 1], { sheet, gate: 'yes' });
        }

        this.deps.status('Checking the last reply…', 'busy');
        const prompt = buildCheck({
            cast: this.deps.cast(),
            sheet,
            context: this.list(reply.index - CHECK_CONTEXT, reply.index - 1),
            reply: this.list(reply.index, reply.index)[0],
            after: this.list(reply.index + 1, through),
            story: this.story(),
        });
        const out = extractJson(await this.deps.claude({ ...prompt, label: 'reply check' }));
        const next = normalizeSheet(out?.sheet);
        if (!out || !next) throw new Error(`Claude did not return a usable answer. ${DECLINED}`);
        if (guard.gone()) return null;

        const result = applyEdits(text, out.edits);
        const patch = { checked: true };
        if (result.applied.length) {
            patch.edited = { original: text, edits: result.applied };
            message.mes = result.text;
            this.fixes.push({ index: reply.index, original: text, text: result.text, edits: result.applied });
        }
        this.setData(message, patch);
        accept();
        this.setData(chat[through], { sheet: next, gate: 'yes' });
        await this.deps.persist(reply.index, { rerender: result.applied.length > 0, save: true });
        if (result.skipped.length) console.warn('[Goldfish Therapy] edits not applied:', result.skipped);
        const n = result.applied.length;
        this.deps.status(n ? `Fixed ${n} continuity slip${n === 1 ? '' : 's'} in the last reply` : 'The last reply is consistent', 'ok');
        return next;
    }

    /** Drop the notes and reads kept on old messages. Fixes ("edited") stay, so they can still be undone. */
    prune(through) {
        const chat = this.deps.chat();
        for (let i = Math.min(through - KEEP_NOTES, chat.length - 1); i >= 0; i--) {
            const d = this.data(chat[i]);
            if (d) {
                delete d.sheet;
                delete d.gate;
                delete d.read;
                delete d.swipeNote;
            }
        }
    }

    // ---------- the read ----------

    /**
     * Where the story stands after message `through`, for the model to think from. Asked of Claude
     * once per message and kept on it, so a swipe or a regenerate gets the same read at no cost.
     * Never throws: a reply written without a read is only as good as it was before.
     */
    readFor(through) {
        const s = this.deps.settings();
        const chat = this.deps.chat();
        const target = chat[through];
        if (!s.read || !target || target.is_system) return Promise.resolve('');
        const kept = cleanRead(this.data(target)?.read);
        if (kept) return Promise.resolve(kept);
        if (this.reading?.target === target && this.reading.text === target.mes) return this.reading.job;

        const chatId = this.deps.chatId();
        const text = target.mes;
        const messages = this.list(through - READ_CONTEXT + 1, through);
        if (!messages.length || messages[messages.length - 1].index !== through) return Promise.resolve('');
        const job = (async () => {
            try {
                if (!this.said || this.said.kind !== 'busy') this.deps.status('Reading the scene…', 'busy');
                const cast = this.deps.cast();
                const prompt = buildRead({ cast, sheet: this.sheetAt(through), messages, story: this.story() });
                const out = extractJson(await this.deps.claude({ ...prompt, label: 'read' }));
                const read = composeRead(out, cast.charName);
                if (!read) throw new Error(`Claude did not return a usable read. ${DECLINED}`);
                if (this.deps.chatId() !== chatId || this.deps.chat()[through] !== target || target.mes !== text) return '';
                this.setData(target, { read });
                return read;
            } catch (error) {
                this.deps.status(`No read of the scene for this reply, so the model thinks it through on its own. ${reason(error)}`, 'warn');
                return '';
            } finally {
                if (this.reading?.job === job) this.reading = null;
            }
        })();
        this.reading = { target, text, job };
        return job;
    }

    /** The read, or nothing if Claude takes longer than the player should be kept waiting. It is still kept for a swipe. */
    readInTime(through) {
        return this.inTime(this.readFor(through), '');
    }

    /** `job`, or `fallback` once the player has waited as long as they should. */
    inTime(job, fallback) {
        const limit = Number(this.deps.settings().readWait) || 0;
        if (!(limit > 0)) return job;
        let timer;
        const late = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), limit); });
        return Promise.race([job, late]).finally(() => clearTimeout(timer));
    }

    // ---------- the swipe note ----------

    /** The versions of `reply` the player has swiped past, oldest first. Only meaningful while a swipe is being written. */
    rejectedVersions(reply) {
        if (!reply || reply.is_user || reply.is_system || !Array.isArray(reply.swipes)) return [];
        const current = Number(reply.swipe_id);
        return reply.swipes
            .map((text, i) => (i === current ? '' : String(text ?? '').trim()))
            .filter(Boolean);
    }

    /**
     * From the second swipe on: what the versions the player turned down had wrong, as a note for
     * this one try. Kept on the player's message together with the versions it was written about,
     * so the same swipe asked again costs nothing and a new set of versions gets a new note.
     * Resolves to { why, note, count } or null. Never throws: without it, a swipe is a plain reroll.
     */
    swipeNoteFor(through, reply) {
        const s = this.deps.settings();
        const chat = this.deps.chat();
        const target = chat[through];
        const rejected = this.rejectedVersions(reply);
        if (!s.swipeHelp || !target || target.is_system || rejected.length < SWIPE_NOTE_AFTER) return Promise.resolve(null);
        const { buildSwipeNote } = prompts;
        const { cleanSwipeNote } = readParts;
        if (typeof buildSwipeNote !== 'function' || typeof cleanSwipeNote !== 'function') return Promise.resolve(null);
        const key = rejected.map(text => `${text.length}:${text.slice(0, 60)}`).join('|');
        const kept = this.data(target)?.swipeNote;
        if (kept?.key === key && kept.note) return Promise.resolve(kept);

        const chatId = this.deps.chatId();
        return (async () => {
            try {
                if (!this.said || this.said.kind !== 'busy') this.deps.status('Reading the versions you turned down…', 'busy');
                const cast = this.deps.cast();
                const messages = this.list(through - SWIPE_CONTEXT + 1, through);
                const read = cleanRead(this.data(target)?.read);
                const prompt = buildSwipeNote({ cast, sheet: this.sheetAt(through), messages, read, rejected, story: this.story() });
                const out = extractJson(await this.deps.claude({ ...prompt, label: 'swipe note' }));
                const note = cleanSwipeNote(out?.note);
                if (!note) throw new Error(`Claude did not return a usable note. ${DECLINED}`);
                if (this.deps.chatId() !== chatId || this.deps.chat()[through] !== target) return null;
                const result = { key, count: rejected.length, why: cleanSwipeNote(out?.why), note };
                this.setData(target, { swipeNote: result });
                return result;
            } catch (error) {
                this.deps.status(`No note for this swipe, so it is a plain reroll. ${reason(error)}`, 'warn');
                return null;
            }
        })();
    }

    // ---------- the hook ----------

    /**
     * Runs just before SillyTavern builds the prompt for a reply. This is the only moment the
     * add-on works on the chat: the player has moved on, so everything already there is accepted.
     * Returns { fixes }: the replies whose text was changed in time for this prompt.
     */
    async beforeGenerate(type) {
        const s = this.deps.settings();
        this.fixes = [];
        if (!s.enabled) {
            this.deps.inject('', '', '');
            return { fixes: [] };
        }
        if (type === 'quiet' || type === 'impersonate') return { fixes: [] };
        const chat = this.deps.chat();
        const last = chat.length - 1;
        // A swipe or a continue rewrites the last message: it is not accepted, and the state that
        // counts is the one before it. Nothing worked out for its old text may carry over.
        const redo = type === 'swipe' || type === 'continue';
        const through = redo ? last - 1 : last;
        if (redo && chat[last]) this.clearData(chat[last], 'sheet', 'edited', 'gate', 'checked', 'read');

        if (s.memoryOnly) {
            // Only the long-term memory: no scene notes, no read, no swipe note, no local check, and
            // no reply is ever changed. Nothing here waits on anything; the memory is written in the
            // background and reaches the prompt from the next reply on.
            this.said = null;
            this.standing = '';
            this.deps.inject('', this.memoryText(through), '', null);
            this.prune(through);
            if (!redo) this.summarizeSoon();
            return { fixes: [] };
        }

        // Claude reads the scene while the notes are being brought up to date: the two run side by
        // side, so the wait is the longer of them, not the sum. A continue carries on mid-reply and
        // gets no read.
        this.said = null;
        const wantsRead = type !== 'continue';
        const asked = wantsRead && Boolean(s.read) && Boolean(chat[through]) && !cleanRead(this.data(chat[through])?.read);
        const reading = wantsRead ? this.readInTime(through) : Promise.resolve('');
        // From the second swipe on, Claude also reads the versions the player turned down.
        const steering = type === 'swipe' ? this.inTime(this.swipeNoteFor(through, chat[last]), null) : Promise.resolve(null);

        let sheet = null;
        let stale = false;
        const failed = error => this.deps.status(`Could not check the last reply or update the scene notes, so nothing was changed. ${reason(error)}`, 'error');
        try {
            if (s.timing === 'after') {
                // Do not wait for Claude: the reply starts from the notes as they were, marked as
                // slightly old, and the check lands while the reply is being written.
                const plan = await this.exclusive(() => this.triage(through));
                if (plan.job) {
                    sheet = this.sheetAt(through);
                    stale = Boolean(sheet);
                    this.exclusive(plan.job).catch(failed);
                } else {
                    sheet = plan.sheet;
                }
            } else {
                sheet = await this.exclusive(async () => {
                    const plan = await this.triage(through);
                    return plan.job ? plan.job() : plan.sheet;
                });
            }
        } catch (error) {
            // Old notes presented as current would contradict the newest message, so none are sent.
            sheet = null;
            stale = false;
            failed(error);
        }
        const read = await reading;
        const steer = await steering;
        // Clothes and injuries that have not changed move from the note before the reply to the
        // top of the prompt, so they are known without being repeated in every reply.
        const previous = sheet ? this.sheetAt(through - 1) : null;
        this.standing = renderStanding(sheet);
        const memory = [this.memoryText(through), this.standing].filter(Boolean).join('\n\n');
        this.deps.inject(renderSheet(sheet, { stale, previous }), memory, read, steer);
        this.prune(through);
        if (asked) {
            // Close the activity line, without hiding what the notes had to say.
            const said = this.said;
            const done = 'Read the scene for the next reply';
            if (read && (!said || said.kind === 'busy')) this.deps.status(done, 'ok');
            else if (read && said.kind === 'ok') this.deps.status(`${said.text}. ${done}`, 'ok');
            else if (!read && said?.kind === 'busy') this.deps.status('The read of the scene was not ready in time, so this reply is written without it', 'warn');
        }
        if (steer) this.deps.status(`Steering this swipe: ${steer.why || steer.note}`, 'ok');
        else if (type === 'swipe' && s.swipeHelp && this.rejectedVersions(chat[last]).length >= SWIPE_NOTE_AFTER && this.said?.kind !== 'warn') {
            this.deps.status('The note for this swipe was not ready in time, so it is a plain reroll', 'warn');
        }
        if (!redo) this.summarizeSoon();
        return { fixes: this.fixes };
    }

    // ---------- memory ----------

    /**
     * Messages up to this index are left out of the prompt, because the memory stands in for them.
     * `budget` is roughly how many tokens of chat the prompt has room for. While the whole chat
     * fits, nothing is left out (-1). After that the cut sits on the end of a memory chapter, as far
     * back as still fits, so the model reads as much of the real chat as it can hold. It moves a
     * chapter at a time, every dozen messages or so, which keeps the beginning of the prompt the
     * same for many turns in a row and the local model's cache warm.
     */
    historyCutoff(budget) {
        const s = this.deps.settings();
        if (!s.enabled || !s.trimHistory || !(budget > 0)) return -1;
        const chapters = this.deps.memory().chapters;
        if (!chapters.length) return -1;
        const chat = this.deps.chat();
        // from[i] = tokens of messages i and later
        const from = new Array(chat.length + 2).fill(0);
        for (let i = chat.length - 1; i >= 0; i--) from[i] = from[i + 1] + messageTokens(chat[i]);
        if (from[0] <= budget) return -1;
        const room = budget * HISTORY_FILL;
        for (const chapter of chapters) {
            if (from[Math.min(chapter.to + 1, chat.length)] <= room) return chapter.to;
        }
        return chapters[chapters.length - 1].to;
    }

    memoryText(index, upTo = Infinity) {
        const s = this.deps.settings();
        const recent = this.list(index - 3, index).map(m => m.text).join('\n');
        return renderMemory(this.deps.memory(), recent, s.memoryBudget, upTo);
    }

    /**
     * The memory note once the cut is known (`cut` from historyCutoff): the lasting facts, and
     * summaries only of the chapters that were left out of the prompt, the newest of them first.
     * A summary of messages the model is reading anyway only takes their room. While the whole chat
     * fits (-1), that is the facts alone. Returns null when the cut is not ours to make (the add-on
     * is off, or trimming is), and the memory stays as it was injected.
     * The cut moves a chapter at a time, so this changes on the same turn the chat's start does and
     * costs the local model's cache nothing extra.
     */
    memoryAfterCut(cut) {
        const s = this.deps.settings();
        if (!s.enabled || !s.trimHistory) return null;
        return [renderMemory(this.deps.memory(), '', s.memoryBudget, cut), this.standing || ''].filter(Boolean).join('\n\n');
    }

    /** Summarize in the background; never holds up the chat. */
    summarizeSoon() {
        this.memLock = this.memLock
            .then(() => this.summarizeDue())
            .catch(error => this.deps.status(`Could not write the memory this time. ${reason(error)}`, 'warn'));
        return this.memLock;
    }

    /** Summarize everything that is old enough, even if a full interval has not built up. */
    summarizeNow() {
        this.memLock = this.memLock.then(() => this.summarizeDue(true));
        return this.memLock;
    }

    async summarizeDue(force = false) {
        const s = this.deps.settings();
        if (!s.enabled) return 0;
        const chatId = this.deps.chatId();
        let made = 0;
        for (let pass = 0; pass < MAX_CHAPTERS_PER_PASS; pass++) {
            const memory = this.deps.memory();
            const range = dueRange({
                chatLength: this.deps.chat().length,
                through: memory.through,
                interval: force ? 1 : s.interval,
                keepRecent: s.keepRecent,
            });
            if (!range) break;
            const messages = this.list(range.from, range.to);
            if (messages.length) {
                this.deps.status('Writing a memory of earlier messages…', 'busy');
                const prompt = buildSummarize({
                    cast: this.deps.cast(),
                    facts: memory.facts,
                    earlier: memory.chapters.slice(-4).map(c => c.summary),
                    messages,
                });
                const out = extractJson(await this.deps.claude({ ...prompt, label: 'memory' }));
                const summary = String(out?.summary ?? '').replace(/\s+/g, ' ').trim();
                if (!summary) throw new Error(`Claude did not return a usable summary. ${DECLINED}`);
                if (this.deps.chatId() !== chatId) return made;
                memory.chapters.push({
                    from: range.from,
                    to: range.to,
                    summary,
                    keywords: (Array.isArray(out.keywords) ? out.keywords : []).map(k => String(k).toLowerCase().trim()).filter(Boolean).slice(0, 14),
                });
                if (Array.isArray(out.facts)) {
                    memory.facts = out.facts.map(f => String(f).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 24);
                }
                made++;
            }
            memory.through = range.to;
            await this.deps.saveMemory();
        }
        if (made) this.deps.status(`Memory updated (${made} new chapter${made === 1 ? '' : 's'})`, 'ok');
        return made;
    }

    // ---------- things the user does ----------

    /** A message's text was edited by hand: what was worked out from it onward no longer holds. */
    async onEdited(index) {
        const chat = this.deps.chat();
        const message = chat[index];
        if (message) {
            this.clearData(message, 'edited');
            // Text the player wrote over a reply is the player's: it is never "fixed".
            if (!message.is_user && !message.is_system) this.setData(message, { checked: true });
        }
        for (let i = index; i < chat.length; i++) this.clearData(chat[i], 'sheet', 'gate', 'read');
        await this.forgetMemoryFrom(index);
    }

    /** Messages were deleted; `length` is the new chat length. */
    async onDeleted(length) {
        await this.forgetMemoryFrom(length);
    }

    async forgetMemoryFrom(index) {
        const memory = this.deps.memory();
        if (memory.through < index) return;
        dropFrom(memory, index);
        await this.deps.saveMemory();
    }

    /** Put a fixed reply back the way the local model wrote it. It is not fixed a second time. */
    async restore(index) {
        const chat = this.deps.chat();
        const message = chat[index];
        const edited = this.data(message)?.edited;
        if (!edited) return false;
        message.mes = edited.original;
        this.clearData(message, 'edited');
        this.setData(message, { checked: true });
        for (let i = index; i < chat.length; i++) this.clearData(chat[i], 'sheet', 'gate', 'read');
        await this.deps.persist(index, { rerender: true, save: true });
        return true;
    }

    /** The player says the notes are wrong: Claude rewrites them with that correction on top. */
    correct(note) {
        return this.exclusive(async () => {
            const chat = this.deps.chat();
            const end = this.acceptedEnd();
            if (end < 0) return null;
            const s = this.deps.settings();
            const prev = this.sheetAt(end);
            this.deps.status('Correcting the scene notes…', 'busy');
            const sheet = prev
                ? await this.advance(prev, end + 1, end, note)
                : await this.advance(null, Math.max(0, end - s.rebuildWindow + 1), end, note);
            this.setData(chat[end], { sheet, gate: 'yes' });
            await this.deps.persist(end, { rerender: false, save: true });
            this.deps.status('Scene notes corrected', 'ok');
            return sheet;
        });
    }

    /** Throw the notes away and work them out again from the recent messages. */
    rebuild() {
        return this.exclusive(async () => {
            const chat = this.deps.chat();
            const end = this.acceptedEnd();
            if (end < 0) return null;
            const s = this.deps.settings();
            for (const m of chat) this.clearData(m, 'sheet', 'gate');
            this.deps.status('Rebuilding the scene notes…', 'busy');
            const sheet = await this.advance(null, Math.max(0, end - s.rebuildWindow + 1), end);
            this.setData(chat[end], { sheet, gate: 'yes' });
            await this.deps.persist(end, { rerender: false, save: true });
            this.deps.status('Scene notes rebuilt', 'ok');
            return sheet;
        });
    }
}
