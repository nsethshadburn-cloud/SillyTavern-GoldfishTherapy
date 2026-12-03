// Every prompt the add-on sends, in one place.

const MAX_MESSAGE_CHARS = 3000;

const SHEET_FORMAT = `The sheet is JSON in exactly this shape:
{
  "place": "where the scene is, short",
  "time": "time of day and how long since the story began, short",
  "world": "one line: the kind of world and its technology level",
  "people": {
    "Name": {
      "position": "posture and where exactly, short",
      "restraints": ["one entry per restraint: what it is, where on the body, how it is fastened"],
      "wearing": ["clothing and worn items that matter"],
      "holding": ["only what is in their hands right now"],
      "condition": ["injuries, exhaustion, lasting bodily effects"]
    }
  },
  "things": ["notable objects in the scene and where each one is"],
  "recent": ["up to 4 short notes on physical facts that changed in the last few messages, most recent last"]
}`;

const SHEET_RULES = `Rules for the sheet:
- Record only what the messages establish. Never invent or assume. Leave a field empty when the story has not said.
- Messages marked (player) are the truth of the story, including when the player narrates what happens to another character.
- Restraints are exact. A restraint that comes off leaves "restraints", and "recent" gets a plain note such as "the collar came off and is no longer on her". A restraint that is loosened but still on stays, with the change described.
- "holding" is only what is in hand now. Something put down or taken away moves to "things" or to the other person. Something drawn or picked up for one moment (a weapon during a chase, a pen to sign) leaves "holding" once that moment is over or the scene moves to another place.
- "people" holds only who is in the scene right now. Someone who has left, or who was left behind when the scene moved, is removed entirely. When an unnamed person turns out to be a named one, keep one entry under the name.
- When the place changes, drop the things left behind and update positions. "things" holds at most 6 objects, all in the current place. When time jumps, update "time".
- "condition" is only for what still limits or marks the body NOW, at most 3 entries per person. A passing effect (tased, winded, dizzy, out of breath, shaking, muscles locked, crying) is dropped as soon as the story moves on from it, and always after a few messages. A lasting injury (a wound, a broken bone) stays, written by what remains of it ("back sore from the taser"), not by the moment it happened.
- When time passes (minutes of talk, a ride, a sleep, a new day): clear every passing effect, rewrite positions from the newest message, and keep in "holding" only what the story still shows in that person's hands. People do not carry a pen, a cup or a snack into the next scene unless the story says so.
- The sheet is only the scene as it is now. Never carry an entry forward just because it was there before: each entry must still be true after the newest message.
- "world" comes from the character card and the story so far. Keep it stable once set.
- "recent" notes are for the last few messages only: at most 3, newest last. Drop a note once it is old.
- "position" is posture and location only.
- Keep every entry literal and at most 12 words. No feelings, no dialogue, no plot.
- Write compact JSON on one line and leave out any field that is empty. Speed matters: the player is waiting.`;

/** What the long-term memory knows, so Claude does not mistake an absent person or an old event for an invention. */
function storyBlock(story) {
    if (!story || (!story.facts?.length && !story.chapters?.length)) return '';
    const lines = ['STORY SO FAR (true background; these people, places and events exist even when the sheet does not list them):'];
    for (const f of story.facts ?? []) lines.push(`- ${f}`);
    for (const c of story.chapters ?? []) lines.push(`- Earlier: ${c}`);
    return lines.join('\n');
}

function clip(text, max = MAX_MESSAGE_CHARS) {
    const s = String(text ?? '').trim();
    return s.length > max ? `${s.slice(0, max)} [...]` : s;
}

/**
 * @param {Array<{index:number, name:string, isUser:boolean, text:string}>} messages
 */
export function transcript(messages) {
    return messages.map(m => `[#${m.index} ${m.name} ${m.isUser ? '(player)' : '(character)'}]\n${clip(m.text)}`).join('\n\n');
}

function castBlock(cast) {
    const lines = [`The AI-written character is ${cast.charName}. The human player's character is ${cast.userName}; the player may also voice other characters and narrate.`];
    if (cast.card) lines.push(`CHARACTER CARD (background only):\n${clip(cast.card, 2200)}`);
    return lines.join('\n\n');
}

/** Bring the sheet up to date with new messages (or build it from nothing). */
export function buildAdvance({ cast, sheet, context, messages, correction = '', story = null }) {
    const system = `You keep the continuity record for a roleplay between a human player and an AI-written character. You never write story text and never comment on the story. Your whole job is a small, exact record of the physical state of the scene, so the story stays consistent.

${SHEET_FORMAT}

${SHEET_RULES}

Reply with JSON only: {"sheet": { ... }}`;
    const parts = [castBlock(cast)];
    if (storyBlock(story)) parts.push(storyBlock(story));
    parts.push(sheet ? `CURRENT SHEET (true before the new messages):\n${JSON.stringify(sheet)}` : 'There is no sheet yet. Build it from the messages below.');
    if (context.length) parts.push(`EARLIER MESSAGES (context only, already counted in the sheet):\n${transcript(context)}`);
    if (messages.length) parts.push(`NEW MESSAGES:\n${transcript(messages)}`);
    if (correction) parts.push(`CORRECTION FROM THE PLAYER (this overrides the sheet and the messages):\n${clip(correction, 800)}`);
    parts.push('Return the sheet as it stands after all of the above.');
    return { system, user: parts.join('\n\n') };
}

/**
 * Check one reply from the AI-written character against the sheet, fix it, and update the sheet.
 * `after` holds the messages that followed the reply (usually the player's next one): they are
 * never edited, only folded into the sheet.
 */
export function buildCheck({ cast, sheet, context, reply, after = [], story = null }) {
    const system = `You are the continuity editor for a roleplay between a human player and an AI-written character (${cast.charName}). A small local model writes ${cast.charName}'s replies and it loses track of physical facts. You check one of its replies against the record and repair it with the smallest possible edits. You never judge the story's content or style.

WHAT COUNTS AS AN ERROR
1. Impossible action: the reply has someone do what their state on the sheet rules out (using hands that are tied behind the back, walking with bound legs, speaking clearly through a gag).
2. Wrong state: a restraint, worn item or held item is described as on when the sheet says it is off, or off when it is on; a position, place or time that contradicts the sheet; an event described as if it had not happened yet, or happening a second time.
3. Not hers to change: ${cast.charName} alters something another character controls (loosens or removes a restraint someone else fastened without a way to do it, ends a spell cast on her, undoes the other character's action). She MAY change her own state through actions that are physically possible for her right now: that is not an error, record it on the sheet.
4. Made-up things: an object, piece of furniture or item of clothing that was never established and that she touches, uses, holds or treats as important. Ordinary background that fits the place (a tree in a forest, a counter in a kitchen) is fine when it is only scenery.
5. Wrong world: technology, brands, religion or other details that cannot exist in the world described on the sheet.

NOT ERRORS, leave alone: emotions, dialogue, opinions, repetition, pacing, word choice, anything the sheet is silent about that is plausible.
- The sheet lists only who and what is in the scene right now. A person, place or past event that the reply mentions, asks about or remembers is NEVER an error for being missing from the sheet. People are never "made up" for being absent.
- "condition" entries (pain, soreness, having been tased or hit earlier, fear, exhaustion) never make an action impossible. Only a restraint, or an injury that plainly rules the action out, does. She may stand, walk, speak and act while hurt.
- When the scene has moved on (time passed, a new place), the reply may move with it. Do not hold a reply to an old position or an old passing effect.
- Do not polish. If you are not sure it is an error, it is not: leave it. When the reply carries through an action the player's character had already started in the previous message, accept it and record it.

HOW TO EDIT
- Each edit replaces one exact piece of the reply. "find" must be copied character for character from the reply, long enough to be unique, and as short as the fix allows.
- Prefer cutting the wrong clause or sentence. When cutting would leave a hole, reword just enough to fit the sheet (for example "wipes her mouth with the back of her wrist" with tied hands becomes "wipes her mouth against her shoulder").
- Never add new events, objects or dialogue. Keep the reply's voice, tense and formatting (asterisks around actions, quotes around speech).
- "why" is one short plain sentence for the player.
- If the reply is consistent, return an empty edits list. Most replies need no edit.

MESSAGES AFTER THE REPLY
Sometimes the messages that came after the reply are shown too. They are already part of the story. Never edit them and never put text from them in "find".
- Judge the reply only against the sheet and what came before it, never against what comes after.
- If a later message from the player goes along with something in the reply (uses the object, answers the action, builds on it), the player has accepted it: it is part of the story now. Do not edit it out; record it on the sheet.
- The sheet you return is the state after the LAST message shown, so fold the later messages in.

${SHEET_FORMAT}

${SHEET_RULES}

Reply with JSON only:
{"edits": [{"find": "...", "replace": "...", "why": "..."}], "sheet": { the sheet as it stands after the last message shown, with your edits applied }}`;
    const parts = [castBlock(cast)];
    if (storyBlock(story)) parts.push(storyBlock(story));
    parts.push(`SHEET (true before the reply):\n${JSON.stringify(sheet)}`);
    if (context.length) parts.push(`RECENT MESSAGES (already counted in the sheet):\n${transcript(context)}`);
    parts.push(`THE REPLY TO CHECK:\n${transcript([reply])}`);
    if (after.length) parts.push(`MESSAGES AFTER THE REPLY (not to be edited, only folded into the sheet):\n${transcript(after)}`);
    return { system, user: parts.join('\n\n') };
}

/** Summarize a stretch of the chat into one chapter and revise the lasting facts. */
export function buildSummarize({ cast, facts, earlier, messages }) {
    const system = `You keep the long-term memory for a roleplay between a human player and an AI-written character. A small local model writes the character and forgets what happened once it scrolls out of view. You write what it needs to remember. You never judge the story.

Write only about the characters and the story, by character name. Never mention the player, "the user", or that this is a roleplay.

Write:
- "summary": at most 110 words, past tense, concrete. Who did what to whom, where, what changed, and any promise, threat, deal, rule or revelation. Use names. No commentary.
- "keywords": 8 to 12 lowercase words or names someone would use when this part of the story comes up again.
- "facts": the full revised list of lasting facts, at most 20, each at most 20 words. Lasting facts stay true and matter later: who people are, relationships, deals and debts, promises, places, powers, permanent changes to a body or a situation. Start from the existing list: keep what still holds, fix what changed, add what is new, drop what stopped being true. Momentary physical state (who is sitting where, what is in whose hand) does not belong here.

Reply with JSON only: {"summary": "...", "keywords": ["..."], "facts": ["..."]}`;
    const parts = [castBlock(cast)];
    parts.push(`EXISTING LASTING FACTS:\n${facts.length ? facts.map(f => `- ${f}`).join('\n') : '(none yet)'}`);
    if (earlier.length) parts.push(`EARLIER CHAPTERS (for continuity, do not repeat them):\n${earlier.map(s => `- ${s}`).join('\n')}`);
    parts.push(`MESSAGES TO SUMMARIZE:\n${transcript(messages)}`);
    return { system, user: parts.join('\n\n') };
}

/**
 * The read: where the story stands, written for the local model to think from.
 * `messages` are the recent ones, oldest first; the last of them is the message the reply answers.
 */
export function buildRead({ cast, sheet, messages, story = null }) {
    const c = cast.charName;
    const system = `A human player and a small local AI model are writing a roleplay together. The model writes ${c}. It writes well and reads badly. Before each reply it thinks to itself, and that is where it goes wrong: it mixes up who said what, forgets where ${c} is and who is in front of ${c}, replays an event the player already narrated as finished, asks again what was just answered, and reuses a line or gesture ${c} has already used several times.

You write the opening of that thinking for it: a short, correct read of where things stand right now. The model carries on from your words, decides what ${c} does, and writes the reply itself. You never write the reply, and you never choose ${c}'s next action or words.

Write the way a careful writer thinks to themself about their character: third person, present tense, plain short sentences, one paragraph. No headings, no lists, no quotation of more than a few words. Cover, in this order, whatever applies:
1. Where ${c} is and who is there right now, and who each of them is to ${c}, in one sentence. Use names. The player may voice several characters; say which one is speaking in the newest message. If the story has moved (another place, another world, time skipped, someone gone or newly arrived), say so plainly and say what is different here (who is no longer present, what power or tool someone had there and does not have here), because the model tends to stay in the earlier scene. Leave posture out unless it matters.
2. What the newest message did and said. What it narrates as done is done: say it has already happened, so the reply begins after it. If it asks ${c} something or leaves ${c} something to answer, say what. Read through typos to what the player meant.
3. What is already settled: what ${c} has been told and so knows, the questions ${c} asked that have been answered, and anything ${c} keeps repeating in the last few replies, in speech or in gesture, with how often (for example "has now asked what the injections are for three times and been told each time", "has threatened him with prison in each of the last four replies and it has not moved him").
4. What is actually open now: the question nobody has answered, the choice in front of ${c}, what ${c} is in a position to act on. One sentence, stated as the situation.
Mention ${c}'s feelings only when something has given them reason to change since the last few replies (fear that has had days to wear down, a threat that turned out harmless, kindness shown), and then say what changed in a few words. When nothing has changed them, say nothing about feelings at all.

Rules:
- Facts only, from the messages, the sheet and the story so far. Never invent an event, an object or a motive. If something is unclear, leave it out. Where the sheet and the newest messages disagree, the messages are right: the sheet may be one message behind.
- Never tell the writer what ${c} should do, say or feel next, and never forbid anything: no "should", "must", "needs to", "do not", "avoid", "keep". You describe the situation; the writer decides.
- The story stays free to move. Never describe anyone as having to stay still, stay quiet or wait.
- At most 110 words. Fewer when little has changed. Speed matters: the player is waiting.

Reply with JSON only: {"read": "..."}`;
    const parts = [castBlock(cast)];
    if (storyBlock(story)) parts.push(storyBlock(story));
    if (sheet) parts.push(`SCENE SHEET (the physical state; it may be one message behind):\n${JSON.stringify(sheet)}`);
    const earlier = messages.slice(0, -1);
    const newest = messages.slice(-1);
    if (earlier.length) parts.push(`RECENT MESSAGES (oldest first):\n${transcript(earlier)}`);
    parts.push(`NEWEST MESSAGE (${c}'s next reply answers this one):\n${transcript(newest)}`);
    parts.push('Write the read.');
    return { system, user: parts.join('\n\n') };
}

// ---- The local model's one-word check ----

// Wording and examples were tuned against the real local model (Pantheon-Reasoning 26B on KoboldCpp):
// 47 of 52 test messages right, and none of the 31 physical ones missed. Without the examples
// the model answers YES to everything; with a bare "look at the last message" it answers at random.

/** Goes between the chat and the question, so the model stops playing its character. */
export const GATE_PAUSE = '[The story is paused. The next request is a separate task and is not part of the story.]';

const GATE_EXAMPLES = [
    ['*He unties her ankles.*', 'YES'],
    ['"Why are you doing this?"', 'NO'],
    ['*She picks up the cup and drinks.*', 'YES'],
    ['*Her eyes narrow.* "I do not believe you."', 'NO'],
    ['*The cuffs are still locked around her wrists as she speaks.* "Let me go."', 'YES'],
    ['I told you already. We leave at dawn.', 'NO'],
    ['*She gets to her feet and walks to the window.*', 'YES'],
    ['*She sighs, voice trembling.* "Fine. Whatever you say."', 'NO'],
];

/** The one-word question about one message. */
export function gateQuestion(message) {
    const examples = GATE_EXAMPLES.map(([m, a]) => `MESSAGE: ${m}\nANSWER: ${a}`).join('\n\n');
    return 'You sort roleplay messages for a continuity checker. Answer with exactly one word: YES or NO.\n\n' +
        'Does anything physical happen in the message? Physical means: a body moves or is moved, hands or limbs do something, ' +
        'an object is touched, used, given, held or mentioned as worn, a restraint is put on, taken off or mentioned, someone is hurt, the place or time changes. ' +
        'Facial expressions, ears, eyes, tears, breathing, tone of voice and feelings do NOT count. If unsure answer YES.\n\n' +
        `${examples}\n\nMESSAGE: ${clip(message, 2000).replace(/\s*\n+\s*/g, ' ')}\nANSWER:`;
}

/** YES unless the model clearly said NO: a wrong YES costs one small Claude call, a wrong NO hides an error. */
export function parseGate(text) {
    const s = String(text ?? '').toUpperCase();
    const yes = s.search(/\bYES\b/);
    const no = s.search(/\bNO\b/);
    if (no !== -1 && (yes === -1 || no < yes)) return false;
    return true;
}
