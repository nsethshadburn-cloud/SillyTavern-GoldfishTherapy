// The read and the lead: a short account of where the story stands, who the character is by now
// and a few things she could do, written by Claude just before the local model writes. The local
// model writes good sentences, reads badly and has no initiative. Its mistakes begin in its own
// thinking (who said what, where she is, what was already answered, "so she just waits"), so this
// is handed to it as the start of that thinking, and it carries on from there.

const MAX_READ = 1900;
const MAX_MOVES = 3;

/** One clean line. */
function line(raw) {
    return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

/** Text as clean lines (the parts of the lead stay on their own lines), or '' when it is not usable. */
export function cleanRead(raw) {
    const text = String(raw ?? '').split('\n').map(line).filter(Boolean).join('\n');
    if (text.length < 20) return '';
    if (text.length <= MAX_READ) return text;
    // Cut at the last full sentence that fits, so the model is never handed half a thought.
    const cut = text.slice(0, MAX_READ);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '), cut.lastIndexOf('.\n'));
    return end > 200 ? cut.slice(0, end + 1) : cut;
}

/**
 * What Claude sent ({read, her, moves}) as the text the model thinks from: where things stand,
 * who she is by now, and what she could do. '' when there is no usable read in it.
 */
export function composeRead(out, charName) {
    if (typeof out === 'string') return cleanRead(line(out));
    const read = line(out?.read);
    if (read.length < 20) return '';
    const parts = [read];
    const her = line(out?.her);
    if (her) parts.push(her);
    const moves = (Array.isArray(out?.moves) ? out.moves : []).map(line).filter(m => m.length > 8).slice(0, MAX_MOVES);
    if (moves.length) parts.push(`What ${charName || 'she'} could do now: ${moves.map((m, i) => `(${i + 1}) ${m}`).join(' ')}`);
    return cleanRead(parts.join('\n'));
}

/**
 * The read as the opening of the model's own thinking. The prompt already ends inside the model's
 * thinking block; this goes right after it. The last line hands the choice to the model and asks
 * for it as a short plan, so it decides and writes instead of circling.
 */
export function readAsThought(read, charName, steer = '') {
    const text = cleanRead(read);
    if (!text && !steer) return '';
    const name = charName || 'She';
    const start = [text, steer].filter(Boolean).join('\n');
    return `${start}\n${name} acts on this without waiting to be led. Plan, one short line each: how this lands on her (body and thoughts); what she does; what she says, several sentences; where the reply ends. One thing she does, then what she says.`;
}

/**
 * The prompt with `thought` placed right after the thinking block it ends with (`prefix` is the
 * text that opens that block), or null when the prompt does not end that way.
 */
export function openThinkingWith(prompt, prefix, thought) {
    const bare = String(prefix ?? '').trimEnd();
    const body = String(prompt ?? '').trimEnd();
    if (!bare || !thought || !body.endsWith(bare)) return null;
    return body + String(prefix).slice(bare.length) + thought;
}

// The model tends to write every move it was offered, each in its own short paragraph, and to end
// on a one-line thought. One move, two paragraphs.
// "Two paragraphs" alone had her spend both on narration and thoughts and never speak. Talking
// through a "shut up" is kept out by Stage Directions' bans, not by leaving speech unmentioned here.
// Two paragraphs is a suggestion, not a rule: she can say more.
// "Nobody but her" is here because this note is the last thing the model reads: told only at the top
// of the prompt, Cydonia still wrote "Cade asks again, quieter this time" and cars arriving.
const NOTE_SHAPE = 'Write one of these, or something better of her own, not several: usually a paragraph of what she does and notices, then what she says out loud, at more length if she has more to say. Nobody but her moves or speaks in it: what the others say or do next is the player\'s to write. Only when she has been told to keep quiet, or is hiding, are her thoughts there instead of speech.';

/** The read as a note right before the model writes, for setups where its thinking cannot be opened. */
export function readAsNote(read) {
    const text = cleanRead(read);
    return text ? `[Where the story stands right now. Read this first, pick what she does, then write the reply. ${text.replace(/\n/g, ' ')} ${NOTE_SHAPE}]` : '';
}

const MAX_SWIPE_NOTE = 420;

/** One line of a swipe note from Claude, or '' when it is not usable. */
export function cleanSwipeNote(raw) {
    const text = line(raw);
    if (text.length < 8) return '';
    if (text.length <= MAX_SWIPE_NOTE) return text;
    const cut = text.slice(0, MAX_SWIPE_NOTE);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    return end > 80 ? cut.slice(0, end + 1) : cut;
}

/** The swipe note ({note, count}) as the words the model is given, for this one try. */
export function swipeNoteText(steer) {
    const note = cleanSwipeNote(steer?.note);
    if (!note) return '';
    const count = Number(steer.count) || 2;
    return `For this reply only: the player turned down the last ${count} versions of it. ${note}`;
}

/** A rough token count for one chat message, on the high side so nothing is promised that does not fit. */
export function messageTokens(message) {
    if (!message || message.is_system) return 0;
    const text = String(message.mes ?? '');
    return text.trim() ? Math.ceil(text.length / 3.2) + 12 : 0;
}
