// The read: a short, correct account of where the story stands, written by Claude just before the
// local model writes. The local model is a good writer and a poor reader. Its mistakes begin in
// its own thinking (who said what, where she is, what was already answered), so the read is
// handed to it as the start of that thinking, and it carries on from there.

const MAX_READ = 1100;

/** Whatever Claude sent, as one clean paragraph, or '' when it is not usable. */
export function cleanRead(raw) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 20) return '';
    if (text.length <= MAX_READ) return text;
    // Cut at the last full sentence that fits, so the model is never handed half a thought.
    const cut = text.slice(0, MAX_READ);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    return end > 200 ? cut.slice(0, end + 1) : cut;
}

/**
 * The read as the opening of the model's own thinking. The prompt already ends inside the model's
 * thinking block; this goes right after it, and the last line hands the decision back to the model.
 */
export function readAsThought(read, charName) {
    const text = cleanRead(read);
    if (!text) return '';
    return `${text}\nSo what does ${charName || 'she'} do now?`;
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

/** The read as a note right before the model writes, for setups where its thinking cannot be opened. */
export function readAsNote(read) {
    const text = cleanRead(read);
    return text ? `[Where the story stands right now. Read this first, then write the reply. ${text}]` : '';
}

/** A rough token count for one chat message, on the high side so nothing is promised that does not fit. */
export function messageTokens(message) {
    if (!message || message.is_system) return 0;
    const text = String(message.mes ?? '');
    return text.trim() ? Math.ceil(text.length / 3.2) + 12 : 0;
}
