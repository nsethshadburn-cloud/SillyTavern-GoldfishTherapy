# Goldfish Therapy

A SillyTavern add-on for local models that lose track of the scene. It does four things:

1. **The read and the lead.** Before each reply Claude writes three short things: where the story stands (where the character is and with whom, what your newest message did, what has already been answered or said), who she is by now (what the story so far has done to her and what she wants), and three different things she could do next. The local model starts its thinking from that, picks one or finds something better, and writes. It no longer has to work the scene out alone, and it no longer has an excuse to stand there and wait for you.
2. **Scene notes.** A short, exact record of the physical state of the scene (where everyone is, who is tied up and how, what is in whose hands, what just changed) is kept up to date and placed in the prompt, so the local model is told the facts instead of guessing them. What everyone wears and any injuries go in the note before the reply only when they change. The rest of the time they sit at the top of the prompt with the memory: a model reminded of a hood or a sprained ankle right before every reply mentions it in every reply.
3. **Reply fixing.** When a reply contradicts the notes or makes something up (using tied hands, a collar that already came off, a pencil from nowhere, a phone in a fantasy world), Claude edits just that part. The original is kept and can be put back with one click.
4. **Memory.** Every so many messages Claude writes a short chapter summary and a list of lasting facts, and those are fed back into the prompt.

Your local model still picks what the character does and writes every word of the reply. Claude does the reading, the bookkeeping, and the thinking about what she could do.

**Memory only.** A good roleplay model often needs none of the first three, and every note added before a reply costs time and can make it stiffer. Tick *Memory only* and the add-on does just the fourth: a short memory every so many messages, written in the background, read by the model at the top of the prompt, and old messages it covers left out a chapter at a time once the chat no longer fits. No scene notes, no read, no swipe notes, no local check, no reply ever changed, and nothing holds a reply up.

## Why the read

A small model writes well and reads badly. In real chats its mistakes started in its own hidden thinking, before it wrote a word: it answered the wrong speaker, thought the character was still in a place she had left, took a stranger for someone she already knew, acted out again something your message had already finished, and asked for the third time a question that had just been answered. Each reply was then written faithfully from that wrong picture.

So the picture is now drawn for it. With a reasoning model set up the usual way (reasoning auto-parse on, and **Start Reply With** set to the reasoning prefix), the read is placed at the very start of the model's thinking, as if it were its own first thought. It carries on from there, decides what happens, and writes. On other setups the read goes in as a short note right before the model writes.

Reading right was not enough. A model that knew exactly where it stood still picked the smallest possible reaction: one gesture, one line, a question back to you. It also kept sliding back to the character card, so a character the story had broken was defiant again two replies later. So the read now comes with a lead:

- **Who she is by now.** What everything so far has done to her, and what she wants this minute. When your narration says she is broken, curious about someone, or has made up her mind, that is stated as fact every turn it still holds. The story wins over the card.
- **Three moves.** Three different, concrete things she could do in this reply, fitted to who she is now. Making sense comes first: each is what she'd believably do right after what just happened, and an order or a question gets her plain answer first. A move gives the gist of what she says, never the line itself: a line written out for the model got copied word for word. When your message already says what she does ("she asks what has been on her mind"), the moves are three ways of doing exactly that. When your message leaves her alone, the moves carry the scene forward without you.

The thinking then ends on a short plan (how it lands on her, what she does, what she says, where the reply ends) instead of an open question. On the model this was built with (three replayed turns, together with the system prompt below), its own thinking went from about 1,400 characters to about 300, and the replies from about 60 words to over 100.

## How a turn goes

A fresh reply is never touched. Read it, swipe it, edit it, delete it: nothing happens. A reply counts as accepted when you send your next message, and that is the only moment the add-on works:

1. You send a message.
2. Claude is asked for the read. This is a short call, and the steps below run at the same time, so the wait is the longer of the two and not the sum.
3. The local model answers one word, YES or NO, about the reply you just accepted and about your message: did anything physical happen in it? (About 0.3 seconds each.)
4. If both are NO, the notes stay as they are.
5. Otherwise a second Claude call checks the accepted reply against the notes, fixes it if needed, and brings the notes up to date with the reply and your message. If you went along with something the reply made up (you took the pencil it invented), it stays: your message is the truth of the story.
6. The local model writes its next reply from the read, the fixed text, the notes and the memory. The read ends by asking for one of the moves, not all three, usually as a paragraph of what she does and then what she says, at more length if she has more to say (her thoughts instead only when she was told to keep quiet or is hiding): given three ideas, the model tends to write every one, each in its own short paragraph.
7. Meanwhile, once enough messages have piled up, Claude writes a memory of the older ones.

A swipe or a regenerate answers the same message, so it gets the same read with no call and no wait.

**When you keep swiping.** The first swipe is a plain reroll. From the second swipe on, you have turned down at least two versions, and that says something. Claude reads the versions you turned down, works out what they had wrong (she repeated herself, talked when she shouldn't, lectured, wrote someone else's lines, missed what the moment meant…), and gives the model a short note for this one try only, right after the read. The note is about this reply, not a rule for the chat: once you move on, it is gone. Each new set of turned-down versions gets its own note, and asking for the same swipe again reuses it. The panel shows the note under **Where the story stands**, and the activity line says why it steered.

While it works, a thin line of light sweeps along the top edge of the message box and fades when it is done. A reply that was changed pulses once and gets a small **✂ fixed** tag next to the name: click it to see what changed and why, and to put the original back. The panel shows what it last did.

## Install

In SillyTavern: Extensions, then Install extension, then paste

```
https://github.com/nsethshadburn-cloud/SillyTavern-GoldfishTherapy
```

Or copy this folder into `data/<your user>/extensions/`. To update later, press the update button next to the add-on in the Extensions list, then refresh the page.

You need:

- A Claude API key saved in SillyTavern (API Connections, Chat Completion, Claude). If you have a saved Claude connection profile, its key is used.
- A local model on a text-completion backend. The one-word check is built for KoboldCpp and llama.cpp with instruct mode on. On other setups it still works, but Claude is asked on every message.

If you use MemoryBooks or another summarizing add-on, turn it off for chats that use this one. Two memory systems spend the prompt twice and can disagree. Turn Goldfish Therapy off for Dungeon Master chats: that add-on keeps its own books.

## Settings

Extensions panel, **Goldfish Therapy**.

| Setting | What it does |
|---|---|
| Read replies aloud (Chatterbox) | The voice. It has its own switch and works whether or not the scene help is on. See **Voice** below. |
| Help the model with the scene | Everything else: scene notes, the read, reply fixing and memory. This is the part that asks Claude and adds to the prompt. Off, with the voice on, is **voice only**: nothing is sent to Claude, nothing is added to the prompt, no reply is edited. |
| Memory only | Off by default. On, only the memory runs (see **Memory only** above), along with *Let the memory stand in for old messages* if that is on. The settings for the notes, the read and reply fixing are hidden while it is on. On a small context the memory is held to about a tenth of it (about 2,900 characters of chapters on 8k), so it never crowds out the chat. |
| When to ask Claude | *Only when the local model says something physical happened* is the default. *On every message* skips the local check. |
| When you send a message and Claude is needed | *Wait for Claude* is the default and the most accurate: the next reply is written from the fixed text and current notes, a few seconds later. *Start the reply right away* removes the wait: the fix and the notes land while the reply is being written, so they only help from the following turn on. |
| Fix continuity slips in replies | Off means the notes are still kept and shown to the model, but replies are never edited. |
| Read the scene for the model before each reply | On by default. This is the read and the lead; see **Why the read** above. Off means the model works the scene out on its own. |
| From the second swipe on, Claude steers the next try | On by default. See **When you keep swiping** above. Off means every swipe is a plain reroll. |
| Let the memory stand in for old messages | Only once a chat is too long to fit in the context. Then the oldest messages that the memory already covers are left out, as few as will make the rest fit, so the model reads as much of the real chat as it can hold. The cut moves a memory chapter at a time, so the prompt keeps the same beginning for many turns and KoboldCpp does not re-read the chat every turn. While the whole chat fits, the model reads all of it. The memory note then sums up only what was left out (the newest of those chapters that fit), since a summary of messages the model is reading anyway only takes their room; while nothing is left out, it is the lasting facts alone. |
| Claude model | `claude-haiku-5-5` by default. |
| Write a memory every N messages | Default 12. The newest 6 messages are never summarized. |
| Scene notes depth | Where the notes sit in the prompt, counted in messages from the end. Default 1 (just before the newest message). |
| Scene notes right now | What the model is currently being told. If it is wrong, type what is true into the box under it and press Correct. |
| Where the story stands | The read and the lead the model was last given: where things stand, who she is by now, and the three moves. If a reply went somewhere odd, this shows what it was told first. |
| Rebuild from the chat | Throws the notes away and works them out again from the last 30 messages. |
| Memory of this chat | The lasting facts and chapter summaries. *Write memory now* and *Forget this chat's memory* do what they say. |

## Voice

Tick **Read replies aloud (Chatterbox)** and each reply is read through your Chatterbox server while it is still being written:

- The first sentence is sent to Chatterbox as soon as it is complete, and it plays while the rest of the reply is generated.
- After that the voice keeps about eight seconds of speech lined up. While it has that much, the reply is voiced in paragraph-sized pieces, which sound best. Whenever it is about to run dry (a slow model, a long paragraph), the next complete sentence is sent at once, so you are not left in silence waiting for a paragraph to finish.
- It can be used on its own. Untick *Help the model with the scene* and the add-on does nothing but read replies aloud.
- Swiping, sending a message, pressing stop, deleting a message or switching chat silences it at once. The request that was with Chatterbox is cancelled, and nothing from the old reply is played afterwards. A small speaker button on the message box also stops it.
- It uses what is already entered in SillyTavern's TTS settings: the Chatterbox server address and voice settings, the voice map (a character mapped to "disabled" stays silent), playback speed, and the narration options (dialogue only, quotes only, skip code blocks, skip tags, the regex).
- SillyTavern's own automatic reading is switched off while this is on, so nothing is read twice, and is switched back on when you turn this off.

**Mute.** The voice obeys a mute switch from any other add-on (the Fishbowl interface has one in its header). Muting stops the voice at once, cancels the request that was with Chatterbox and drops everything queued. Unmuting does not resume the old reply: the voice comes back with the next reply. For add-on authors: set `localStorage.stVoiceMuted` to `'1'` or `'0'` and fire a `st-voice-mute` event on `window` with `detail.muted`.

Limits: it works with the Chatterbox provider only, reads the character's replies only (not yours, and not a new chat's greeting), uses one voice per character, and is meant for one-on-one chats.

## What it costs and how long it takes

Measured on a 26B local model on KoboldCpp and `claude-haiku-5-5`:

- The local one-word check takes about 0.3 seconds and does not disturb KoboldCpp's cache. It is sent as a continuation of the prompt the last reply was written from, so only the new message is new.
- A Claude call for the notes takes 2.5 to 5 seconds. The read with its lead took 10 to 15 seconds on a live setup with `claude-haiku-5-5`, nearly all of it Claude thinking before it answers. Since 0.5.1 the prompt tells it to answer straight away; how much that saves has not been timed reliably yet.
- With the default settings, sending a message waits for the read, and for the notes call too when the reply before it or your message had something physical in it. The two run side by side. If the read is not back within 20 seconds, the reply is written without it.
- In the chats this was built from, the model spent 4 to 10 seconds of every reply on its own thinking. With most of that thinking handed to it, it should have less left to do, but this is not measured yet.
- The first swipe costs nothing: it is written from the same read and from the notes as they stood before the reply, and no model is asked anything. From the second swipe on, one small Claude call reads the versions you turned down, and the swipe waits for it (at most as long as for the read).
- There are now up to two small Claude calls per turn instead of at most one, plus the memory call every so many messages, which never holds anything up. On `claude-haiku-5-5` that is still a fraction of a cent per turn. The panel shows a running estimate for the month.

In testing the local check got 47 of 52 messages right and never said NO to a physical one. Its mistakes are extra YES answers, which cost one small Claude call each.

## What it does not do

- It does not write the reply. Claude offers three moves; the local model picks one, or its own, and writes it. If you want her to do something else, say so in your message: your message always wins.
- It fixes a reply only after you have moved on from it. What you read first, and what text-to-speech reads, is always the reply as the model wrote it. The read is what makes that first version better.
- If Claude declines to write a read, or is slow, the reply is written without one. Nothing is shown; the panel says so under last activity.
- It does not fix a reply you edited by hand, or one you put back with *Put the original back*.
- If Claude declines a message or the call fails, nothing is changed and a red notice says so. Nothing is retried in a loop. The next turn picks the missed reply up.
- It only reads what the chat says. If the notes are wrong, correct them in the panel.

## The system prompt that goes with it

The lead only helps if the system prompt lets the character use it. A prompt that orders one short beat per turn, no inner thoughts and no outcomes gets exactly that, whatever the lead says. `presets/system-prompt.txt` and `presets/post-history.txt` are the pair this version was tested with: paste the first into the System Prompt box and the second into Post-History Instructions. They ask for two to four short paragraphs, her thoughts in the narration, and one thing of her own in every reply, and they tell the model to trust the read instead of thinking it all through again.

Check the character card too. Rules such as "one beat per turn", "attempts, not outcomes" or "she never breaks" make her passive no matter what else is set.

## One thing to check in SillyTavern itself

Response Length is taken out of the context before anything else. If it is set to most of the context (for example 10,000 out of 15,000), the card, the notes, the memory and the chat have to share what is left, and the model only ever sees the last few messages. Nothing else makes up for that. When it is over 40 percent, a notice comes up the first time you send a message, and the panel shows a warning: click either one to set Response Length to 1500, which is plenty for a thought and a reply.

## For developers

- `src/core/` has no SillyTavern in it: the read, the scene sheet, the exact-match editor, the memory, the prompts, and the turn logic (`engine.js`), which takes everything it needs through one `deps` object.
- `src/st/` is the wiring: `st.js` is the only file that imports SillyTavern internals.
- `npm test` runs the core tests and the turn logic against a fake chat, a fake local model and a fake Claude.
