// Turning a reply into pieces to read aloud, while it is still being written.
//
// The first piece is kept short so the voice can start almost at once; the rest follow in
// paragraph-sized pieces that are sent to the voice server while the earlier ones play. When the
// caller says the voice is about to run dry ("eager"), the next piece is one short sentence again.

const QUOTES = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g;

function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Same reading of "/pattern/flags" as SillyTavern's own voice settings use. */
export function parseRegex(input) {
    try {
        const m = String(input ?? '').match(/(\/?)(.+)\1([a-z]*)/i);
        if (!m) return null;
        if (m[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(m[3])) return new RegExp(String(input));
        return new RegExp(m[2], m[3]);
    } catch {
        return null;
    }
}

/**
 * What of a piece of reply text gets spoken, following SillyTavern's own voice settings.
 * @param {string} text
 * @param {{skipCodeblocks?:boolean, skipTags?:boolean, passAsterisks?:boolean, dialoguesOnly?:boolean,
 *          quotedOnly?:boolean, regex?:RegExp|null, name?:string, keepName?:boolean}} o
 */
export function speakable(text, o = {}) {
    let t = String(text ?? '');
    if (o.skipCodeblocks) t = t.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
    if (o.skipTags) t = t.replace(/<.*?>[\s\S]*?<\/.*?>/g, '');
    if (!o.passAsterisks) t = o.dialoguesOnly ? t.replace(/\*[^*]*?(\*|$)/g, '') : t.replaceAll('*', '');
    if (o.regex) t = t.replace(o.regex, '').replace(/\s+/g, ' ');
    if (o.quotedOnly) t = (t.match(QUOTES) ?? []).join('. ');
    t = t.replace(/!\[.*?]\([^)]*\)/g, '');
    t = t.replace(/\s+/g, ' ').trim();
    if (o.name && !o.keepName) t = t.replace(new RegExp(`^${escapeRegex(o.name)}:\\s*`), '');
    return /[\p{L}\p{N}]/u.test(t) ? t : '';
}

/** True when no *action* or "quote" is left open at the end of `text`. */
function closed(text) {
    let stars = 0, straight = 0, curly = 0;
    for (const ch of text) {
        if (ch === '*') stars++;
        else if (ch === '"') straight++;
        else if (ch === '“') curly++;
        else if (ch === '”') curly--;
    }
    return stars % 2 === 0 && straight % 2 === 0 && curly === 0;
}

export class Chunker {
    /**
     * @param {{clean?:(piece:string)=>string, first?:number, rest?:number, max?:number, start?:number}} o
     *   first = the least spoken text in the opening piece; rest = in each later piece;
     *   max = a piece is cut at any sentence end once this much raw text is waiting;
     *   start = where in the reply to begin (for a reply that is being continued).
     */
    constructor({ clean = s => s.trim(), first = 30, rest = 170, max = 520, start = 0, strict = true } = {}) {
        this.clean = clean;
        // strict = never cut inside an open *action* or "quote". Needed when the cleaning treats those
        // spans differently (dialogue only, quotes only); otherwise a cut anywhere between sentences is fine.
        this.strict = strict;
        this.first = first;
        this.rest = rest;
        this.max = max;
        this.pos = start;
        this.made = 0;
    }

    /**
     * Give it the reply's whole text so far. Returns the new pieces that are ready to speak.
     * @param {string} raw
     * @param {boolean} final true once the reply is finished: whatever is left comes out
     * @param {{eager?:boolean}} [o] eager = little speech is lined up, so the next piece may be as short as the first
     */
    push(raw, final = false, { eager = false } = {}) {
        const text = String(raw ?? '');
        const out = [];
        if (text.length < this.pos) this.pos = text.length;   // the reply got shorter under us
        for (;;) {
            const cut = this.nextCut(text, final, eager && out.length === 0);
            if (cut < 0) break;
            const piece = this.clean(text.slice(this.pos, cut));
            this.pos = cut;
            if (piece) {
                out.push(piece);
                this.made++;
            }
        }
        return out;
    }

    /** Where the next piece ends, or -1 when more text is needed first. */
    nextCut(text, final, eager = false) {
        const from = this.pos;
        if (!text.slice(from).trim()) {
            if (final) this.pos = text.length;
            return -1;
        }
        const want = this.made === 0 || eager ? this.first : this.rest;
        const ends = /([.!?…]+["'”’)\]*]*)(\s+|$)|\n+/g;
        ends.lastIndex = from;
        let fallback = -1;
        for (let m; (m = ends.exec(text));) {
            const end = m.index + m[0].length;
            // A sentence end with nothing after it yet may still grow ("3." of "3.5", "..." of a pause).
            if (!final && end >= text.length && !m[0].includes('\n')) break;
            const piece = text.slice(from, end);
            const spoken = this.clean(piece).length;
            const paragraph = m[0].includes('\n');
            const enough = spoken >= want || (paragraph && spoken >= Math.min(want, 60));
            if (enough && (!this.strict || closed(text.slice(0, end)))) return end;
            if (enough && fallback < 0) fallback = end;
            if (fallback >= 0 && end - from >= this.max) return fallback;
        }
        if (final) return text.length;
        return -1;
    }
}
