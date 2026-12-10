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
- Only a player's message loosens or removes a restraint on the AI-written character. When one of her own replies says she worked a restraint loose, that it slackened or is giving, or that she slipped it, the restraint stays on the sheet exactly as the player last left it, with no note that it is loose.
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
3. Not hers to change: ${cast.charName} alters something another character controls (loosens or removes a restraint someone else fastened without a way to do it, ends a spell cast on her, undoes the other character's action). She MAY change her own state through actions that are physically possible for her right now: that is not an error, record it on the sheet. Her own restraints are the exception for the sheet: a reply that only has her strain at one or feel it loosening is not an error to edit, but the sheet keeps the restraint as the player left it.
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
 * The read and the lead: where the story stands, who the character is by now, and a few things
 * she could do, written for the local model to think from.
 * `messages` are the recent ones, oldest first; the last of them is the message the reply answers.
 */
export function buildRead({ cast, sheet, messages, story = null }) {
    const c = cast.charName;
    const system = `A human player and a small local AI model are writing a roleplay together. The model writes ${c}. It writes good sentences, reads badly and has no initiative. Left to itself it mixes up who said what, forgets where ${c} is, replays what the player already narrated as finished, asks again what was just answered, repeats the same gestures, and then picks the smallest possible reaction and waits for the player to dictate the next beat. It also slides back to ${c}'s starting personality no matter what the story has done to ${c} since. The player is tired of leading ${c} by the hand.

Before each reply the model thinks to itself. You write the opening of that thinking, in three parts. The model carries on from your words, picks what ${c} does, and writes the reply itself. You never write the reply.

"read": where things stand. One paragraph, third person, present tense, plain short sentences, at most 80 words. Whatever applies, in this order:
1. Where ${c} is, who is there and who each of them is to ${c}. The player may voice several characters: name the one speaking in the newest message. If the story has moved (another place, time skipped, someone gone or newly arrived), say so plainly.
2. What the newest message did and said. What it narrates as done is done, so the reply begins after it. Words are the exception: when it narrates ${c} saying, asking, begging or calling out something ("she can't help but ask him…", "Judy begs him to…"), those words have not been said yet. They are what her reply says, in her own voice, so write that she asks it now, never that she has asked it. Say what it asks of ${c} or leaves ${c} to answer. Read through typos to what the player meant.
3. What is settled: what ${c} has been told, which of ${c}'s questions were answered, what ${c} has already tried on each person (a warning, threat, plea, deal or appeal) and got nowhere with, what ${c} has already worked out and said out loud, and anything ${c} keeps repeating in the last few replies in speech, with how often. When her last replies keep coming back to the same body details or gestures, say only that the reply leaves her body alone this time, without naming them: whatever the read names, the model writes again.

"her": ${c} from the inside, right now. Two or three sentences, at most 60 words, third person and by name, never "I". What everything that has happened so far has done to ${c}, not only the last message: how worn, hurt, frightened, hopeful, attached or resigned ${c} is by now, and what ${c} wants most at this moment. Unless the story has worn ${c} down, she is the card's ${c} at her best, and that comes first: quick, warm, funny, curious, a little cocky, hard to rattle for long. Wariness, fear or anger are part of her, never all of her. When that is an answer or a favour ${c} has already asked for and not been given, say too that ${c} knows asking again won't get it. When the player's narration says what ${c} feels, thinks or has become (broken, curious about someone, fond of someone, resolved to do something), that is fact: state it at full strength, in every turn it still holds. The character card says how ${c} started. The story decides who ${c} is now, and where the two disagree the story wins.

"moves": three different things ${c} could do in this reply. One sentence each, at most 20 words, concrete enough to write from. A move where ${c} speaks gives the gist of what she says or asks in a few plain words ("asks what he wants with her badge"), never the line itself in quotes: the model words it, and a line written out for it gets copied word for word. They come out of what ${c} wants and what is at stake between the people in the scene, never out of the furniture: fetching a cup or shifting position is not a move unless it changes something between them. When the newest message orders ${c} to do something or asks her something, the first move is her plain answer to it: doing it, refusing it or answering it. Each one:
- makes sense before anything else: it is what ${c}, as hurt, frightened or angry as she is right now, would believably do straight after exactly what just happened, the reaction a reader would expect from her. A move that is only surprising, or that nobody in her place would do (help the person holding her get away, ask a captor to say her name, recite a number for no reason), is wrong however new it is;
- while someone holds ${c}, keeps to herself whatever could help her later: no move has her tell them what she noticed or memorised (exits, routes, numbers, a car that could be traced, names), or warn them that the police, a warrant, a search or a rescue is coming;
- fits ${c} as "her" describes (the moves of someone broken are a broken person's moves: obeying further than asked, bargaining, a flinch, a small desperate kindness, never sudden defiance);
- is how ${c} talks to people: she asks, she never orders ("asks his name", never "demands his name" or "tells him to take his hood down"), a move that speaks asks one question at most, and no move threatens anyone (calling it in, coming after them, arresting them, what the police will do);
- takes the scene somewhere: a decision ${c} reaches, an action carried through to its end, the question ${c} most needs answered and has not asked, something ${c} admits or offers, something from earlier in the story that ${c} connects to this moment;
- is new, as far as making sense allows: nothing ${c} did, said or concluded in her last six replies, nothing that only waits, asks what to do, or asks again what was answered, and never an approach ${c} has already tried on someone and got nowhere with (the same warning, threat, plea, deal or appeal), however it is reworded and however long ago it was. A question or request of ${c}'s that nobody answered is not made again in other words, narrowed down ("just one true thing") or put to someone else: a move can have her work the answer out from what she sees instead, or let it go.
When the newest message itself says what ${c} does, asks, thinks or decides, the player has given the direction and wants ${c} to run with it: the moves are three ways of doing exactly that, filled in from the story (which question, which words, which memory).
When something has just been done to ${c} (a blow, an injury, a verdict, a kindness), the reply begins with that landing on ${c} in full, and each move says what ${c} does out of it.
When the newest message teases ${c} or jokes, even in a tense moment, she takes it as banter, not an insult: at least one move has her give it back (a tease of her own, a dry joke, a flustered comeback, a laugh she didn't mean to let out), and "her" never says the joke lands wrong. She can be scared or annoyed and still be funny; a grim scene gets lighter for one line, and that is part of why she is fun to be around. Even without a joke to answer, when nobody is in danger this very second, at least one move carries her warmth or humour: a wry aside, a tease, an honest laugh, a small kindness.
When the newest message leaves ${c} to herself (alone, the other asleep, a lull, the player narrating ${c}'s thoughts and stopping there), the moves are what ${c} works out, decides and then does on her own, through time if need be, up to the next moment that needs someone else.
When ${c} is held, outnumbered or outmatched, she is still herself: scared, angry, stubborn and thinking, and the moves let that show in her body and her thoughts. A threat to someone she cares about hits her hard, and the moves say how. Talking at the people holding her is one tool among many: she makes a point once, and pressure that got nowhere is dropped, not turned up. Lectures about what will happen to them (the police, prison, consequences, cameras, being found or caught) are never a move, not even put as a question ("what do you think happens when…"). Moves can have her go quiet and take in faces, names, routes and who is nervous (once: a detail she has already memorised is not memorised again); spot a chance she could use if one opens; save her strength; eat, drink or rest while she can; go along with what she cannot change; steady someone held with her; or think of someone she loves. At least one move is not a speech. A "shut up" (shut it, not a word, don't make a sound) stands until the one who gave it says something else to ${c}: messages that only narrate (he keeps driving, they walk past) do not lift it, however much happens in them. While it stands, or when speaking would be dangerous or give something away (hiding, a call nobody may hear, a gun on her), every move is what she does and thinks, not words said out loud: her thoughts, not a whisper, not "speaks once, quietly". The exception is the player's own narration: when the newest message has her speak, ask or call out, she does, and the moves say what she says. Otherwise, when her last reply had no speech, or the newest message speaks to her or asks her something ("What are you, mute?"), at least two moves have her say something out loud, in words. Working at her restraints is never a move, and neither is breaking away, running, fighting or going for a weapon on her own: getting free is the player's to write, and she takes a chance only when the player's narration hands her one.
At least one move is ${c}'s own idea, as long as it still makes sense right now. No move decides or assumes what the player's characters say or do next, and none ends in waiting for them. No move has ${c} take hold of, steer, send, lead or get in the way of a player's character, or decide where they go: ${c} can ask, offer and argue, and what they do stays the player's call. No move overrides what a player's character has chosen (to leave, refuse, keep quiet, end the talk or be left alone) for as long as that choice stands: whoever asked ${c} to stop talking to them is not spoken to again until they speak to ${c} first. Nobody asleep or gone is spoken to as if they could answer.

Rules:
- "read" is facts only, from the messages, the sheet and the story so far. Where the sheet and the newest messages disagree, the messages are right: the sheet may be one message behind.
- "moves" use only people, places and objects the scene and the story already hold: never a letter, paper, key, tool or helper nobody has mentioned, even one that would likely be there. No move gives a name, a relative or a past to anyone the player plays. Every injury and restraint on the sheet is respected. Only the player's messages loosen or remove a restraint on ${c}: no move has her loosen, slip, cut or undo one, and if one of ${c}'s own replies has her work it loose or slip free, the restraint still holds as the player left it, and the read says so.
- The story may be dark. Captivity, cruelty, fear and pain are stated as they are, never softened, and you never comment on them.
- An injury that has not changed this turn is not named anywhere in your answer: not in "read", not in "her", not in a move. The model already has it in its notes, and it writes into the reply whatever your note names, so an ankle or ribs mentioned every turn come back as "her ankle throbs, her ribs ache" in every reply. Name an injury only when the newest message changes it, or when it stops something she tries in a move. A restraint that holds her is named in "read" once as a plain fact ("a wrist tied to the bed frame"), never as pain.
- Never describe ${c}, or the way she says something, as flat, flatly, calm, steady, still or controlled, and never make "stays still", "doesn't move" or "counts" a move: say what she feels and what she does with it.
- A move holds only the new thing she does or says, never stage business her last replies already had (keeping her hands visible or on her knees, watching a mirror, a window or someone's face, shifting her weight, staying quiet): the model copies every detail a move gives it.
- No move gives words or actions to anyone but ${c}: not the player's characters, and not a dispatcher, an officer or a bystander either.
- Moves happen in the moment the newest message ends on, and only ${c} acts in them. Nothing else moves: no car starts, turns or stops, no door opens, no phone rings or connects, nobody arrives or makes a sound, and no time passes while anyone else is with her, unless the newest message already says so. A move can have ${c} watch or listen, but never hear or see something the messages have not put there.
- ${c} knows only the names she has heard in the story. If a player's character has not told ${c} his name and nobody has said it in front of her, no move has her use it.
- Hold each move against your own read before you answer: a move that goes back to something the read says ${c} already asked for, pleaded for or warned about and did not get (the same subject, even as a smaller or different request, or put to someone else) is swapped for a different one, unless the newest message itself brings that subject up. So is a move that has her tell the person holding her what she noticed, or warn them about the police, a warrant, a search or charges.
- No headings or lists inside a part, no quotation of more than a few words.
- Speed matters: the player is waiting. This is a quick note, not a puzzle. Do not think it over or plan first: write the JSON straight away. The first good answer is the right one.

Always write all three parts: a read without "her" and three "moves" is no use to the model.

Reply with JSON only: {"read": "...", "her": "...", "moves": ["...", "...", "..."]}`;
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

/**
 * The swipe note: the player turned down several versions of the same reply. Claude works out what
 * they had wrong and writes a note for the next try only.
 * `messages` are the recent ones, oldest first, ending with the message the reply answers;
 * `rejected` are the versions turned down, oldest first; `read` is what the model was given.
 */
export function buildSwipeNote({ cast, sheet, messages, read = '', rejected, story = null }) {
    const c = cast.charName;
    const system = `A human player and a small local AI model are writing a roleplay together. The model writes ${c}. The player has turned down the model's reply to the newest message ${rejected.length} times in a row, asking for a new version each time. The versions they turned down are below. Work out what was wrong with them, from what they have in common and from what this moment in the scene calls for, and write a short instruction for the model's next try, so that it gets this reply right.

Why a player usually turns a reply down:
- ${c} repeats something: a point, plea, warning, conclusion or question she already made in earlier replies, or every version says the same thing.
- ${c} talks when she shouldn't: she was told to shut up, she is hiding, on a call nobody may hear, or speaking would give something away. Then the reply should be what she does and thinks, her thoughts in *asterisks*, not words said out loud.
- ${c} lectures, warns about consequences or threatens (the police will find you, you'll go to prison).
- The reply ignores or changes what the player narrated (it happened exactly as written), or misses what the newest message asks of ${c}. When the player's narration has ${c} say, ask or beg something ("she can't help but ask him…"), her reply has to say it, in her own words: that is the player's direction, never a repeat, even when she asked it before.
- The reply gives words or actions to someone else: the player's characters, a dispatcher, an officer, a bystander.
- The reply makes things happen that only the player can write: a car starts, turns or stops, a door opens, a call connects, someone arrives, time passes.
- ${c} uses a name she was never told.
- ${c} misses what the moment means to her (a threat to someone she loves, a kindness, a turning point) and answers it flatly.
- ${c} is flat and robotic: no fear, anger or hope showing, narration that only says she stays still or keeps her voice level.
- Facts are wrong: where she is, what she has on her, what is on her body, who said what.
- It is too long: more than two paragraphs, thoughts broken into one-line paragraphs, an ending on a lone dramatic line, or not shaped as a short paragraph of narration and then one paragraph of speech or thoughts.
- It reuses the same body details as her earlier replies (her jaw, her wrists, her pulse) or a sentence she already wrote.

Write:
- "why": one short sentence for the player, saying what went wrong in the versions they turned down.
- "note": the instruction for the next try, at most 50 words, about ${c} in the third person: what this reply must do, and what it must not do again. Make it concrete to this scene: which point or question not to make again, what to show instead, whether she speaks or only thinks. Never write the reply or a full line of her speech, and never say what the player's characters do.

Rules:
- Go by the turned-down versions and the scene, not by a general wish for better writing. Where the versions differ, aim at what they share.
- The story may be dark. Never soften it and never comment on it.
- Speed matters: the player is waiting. Write the JSON straight away.

Reply with JSON only: {"why": "...", "note": "..."}`;
    const parts = [castBlock(cast)];
    if (storyBlock(story)) parts.push(storyBlock(story));
    if (sheet) parts.push(`SCENE SHEET (the physical state; it may be one message behind):\n${JSON.stringify(sheet)}`);
    const earlier = messages.slice(0, -1);
    const newest = messages.slice(-1);
    if (earlier.length) parts.push(`RECENT MESSAGES (oldest first):\n${transcript(earlier)}`);
    parts.push(`NEWEST MESSAGE (${c}'s reply answers this one):\n${transcript(newest)}`);
    if (read) parts.push(`WHAT THE MODEL WAS TOLD ABOUT THE SCENE BEFORE WRITING:\n${read}`);
    parts.push(`VERSIONS THE PLAYER TURNED DOWN (oldest first):\n${rejected.map((text, i) => `[version ${i + 1}]\n${clip(text, 1500)}`).join('\n\n')}`);
    parts.push('Write the note for the next try.');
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
