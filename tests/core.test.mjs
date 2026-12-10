import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJson } from '../src/core/json.js';
import { normalizeSheet, renderSheet, renderStanding } from '../src/core/sheet.js';
import { applyEdits, tidy } from '../src/core/edits.js';
import { dueRange, dropFrom, selectChapters, renderMemory, normalizeMemory } from '../src/core/memory.js';
import { parseGate, buildCheck, buildAdvance, buildRead } from '../src/core/prompts.js';
import { cleanRead, composeRead, readAsThought, readAsNote, openThinkingWith, messageTokens } from '../src/core/read.js';

test('the read prompt marks the newest message, and gives the sheet and the story as background', () => {
    const cast = { charName: 'Mira', userName: 'Tom', card: 'A caravan guide.' };
    const messages = [
        { index: 7, name: 'Mira', isUser: false, text: '"What are those for?"' },
        { index: 8, name: 'Doctor', isUser: true, text: 'Vaccines. They are safe.' },
    ];
    const p = buildRead({ cast, sheet: { place: 'white room' }, messages, story: { facts: ['Rook locked her up.'], chapters: [] } });
    assert.match(p.user, /RECENT MESSAGES \(oldest first\):\n\[#7 Mira \(character\)\]\n"What are those for\?"\n\nNEWEST MESSAGE \(Mira's next reply answers this one\):\n\[#8 Doctor \(player\)\]\nVaccines\./);
    assert.match(p.user, /SCENE SHEET[\s\S]*white room/);
    assert.match(p.user, /STORY SO FAR[\s\S]*Rook locked her up\./);
    assert.match(p.system, /The story decides who Mira is now/);
    assert.match(p.system, /three different things Mira could do/);
    assert.ok(p.system.endsWith('{"read": "...", "her": "...", "moves": ["...", "...", "..."]}'));
    const first = buildRead({ cast, sheet: null, messages: messages.slice(1) });
    assert.doesNotMatch(first.user, /RECENT MESSAGES|SCENE SHEET|STORY SO FAR/);
});

test('the read is cleaned, and handed over as the start of a thought or as a note', () => {
    assert.equal(cleanRead('  Mira is in the white room   with the doctor.  \n\n  She is worn out. '), 'Mira is in the white room with the doctor.\nShe is worn out.');
    assert.equal(cleanRead('No.'), '', 'a few stray words are not a read');
    assert.equal(cleanRead(null), '');
    const long = cleanRead(`${'She is in the white room with the doctor. '.repeat(60)}`);
    assert.ok(long.length <= 1900 && long.endsWith('.'), 'an overlong read is cut at the end of a sentence');
    const thought = readAsThought('Mira is in the white room with the doctor.', 'Mira');
    assert.ok(thought.startsWith('Mira is in the white room with the doctor.\nMira acts on this without waiting to be led.'));
    assert.match(thought, /Plan, one short line each/, 'the last line asks for a short plan, so the model decides instead of circling');
    assert.equal(readAsThought('', 'Mira'), '');
    assert.match(readAsNote('Mira is in the white room with the doctor.\nShe is worn out.'), /^\[Where the story stands right now\..*doctor\. She is worn out\. Write one of these.*says out loud.*instead of speech\.\]$/);
    assert.equal(readAsNote('  '), '');
});

test('the lead is put together from what Claude sent: where things stand, who she is by now, what she could do', () => {
    const out = { read: ' Mira is in the white room\n with the doctor. ', her: 'Mira is worn down and wants out.', moves: ['Mira asks what is in the vial.', ' ', 'Mira tries the door while his back is turned.', 'Mira offers a trade.', 'A fourth one.'] };
    assert.equal(composeRead(out, 'Mira'),
        'Mira is in the white room with the doctor.\nMira is worn down and wants out.\nWhat Mira could do now: (1) Mira asks what is in the vial. (2) Mira tries the door while his back is turned. (3) Mira offers a trade.');
    assert.equal(composeRead({ read: 'Mira is in the white room with the doctor.' }, 'Mira'), 'Mira is in the white room with the doctor.', 'an old-style read with nothing else still works');
    assert.equal(composeRead({ her: 'Mira is worn down.', moves: ['Mira asks what is in the vial.'] }, 'Mira'), '', 'no read, no lead');
    assert.equal(composeRead(null, 'Mira'), '');
    assert.equal(composeRead('Mira is in the white room\nwith the doctor.', 'Mira'), 'Mira is in the white room with the doctor.');
});

test('the read goes right after the opened thinking block, and nowhere when the prompt does not end in one', () => {
    const prefix = '<|channel>thought\n';
    const prompt = `<|turn>user\nHello<turn|>\n<|turn>model\n${prefix}`;
    assert.equal(openThinkingWith(prompt, prefix, 'She is home.'), `${prompt}She is home.`);
    assert.equal(openThinkingWith(prompt.trimEnd(), prefix, 'She is home.'), `${prompt}She is home.`, 'a trimmed prompt gets its line break back');
    assert.equal(openThinkingWith('<|turn>model\n', prefix, 'She is home.'), null);
    assert.equal(openThinkingWith(prompt, '', 'She is home.'), null);
    assert.equal(openThinkingWith(prompt, prefix, ''), null);
    assert.equal(messageTokens({ mes: 'x'.repeat(320) }), 112);
    assert.equal(messageTokens({ mes: 'hidden', is_system: true }), 0);
    assert.equal(messageTokens({ mes: '  ' }), 0);
});

test('extractJson finds the object inside chatter and code fences', () => {
    assert.deepEqual(extractJson('Sure!\n```json\n{"a": {"b": "x } y"}}\n```\nDone.'), { a: { b: 'x } y' } });
    assert.equal(extractJson('I cannot help with that.'), null);
    assert.deepEqual(extractJson('{broken} then {"ok": true}'), { ok: true });
});

test('normalizeSheet repairs sloppy input and drops empty words', () => {
    const sheet = normalizeSheet({
        place: '  forest   camp ',
        people: { Mira: { position: 'on a log', restraints: 'wrists tied behind back', holding: ['nothing'], wearing: ['cloak', 'cloak'] } },
        things: [{ item: 'key', where: 'on his belt' }],
    });
    assert.equal(sheet.place, 'forest camp');
    assert.deepEqual(sheet.people.Mira.restraints, ['wrists tied behind back']);
    assert.deepEqual(sheet.people.Mira.holding, []);
    assert.deepEqual(sheet.people.Mira.wearing, ['cloak']);
    assert.deepEqual(sheet.things, ['key on his belt']);
    assert.equal(normalizeSheet({}), null);
    assert.equal(normalizeSheet('nope'), null);
});

test('renderSheet says out loud when someone is free and empty-handed', () => {
    const text = renderSheet(normalizeSheet({ place: 'tent', people: { Mira: { position: 'lying down' } }, recent: ['the collar came off'] }));
    assert.match(text, /Mira: Position: lying down\. Restraints: none, free to move\. Holding: nothing\./);
    assert.match(text, /Just changed: the collar came off/);
    assert.equal(renderSheet(null), '');
});

test('renderSheet leaves out clothes and injuries that have not changed, renderStanding keeps them', () => {
    const before = { place: 'diner', people: { Cade: { position: 'booth', wearing: ['hood up'] }, Judy: { position: 'booth', condition: ['sprained ankle'] } } };
    const now = { place: 'diner', people: { Cade: { position: 'booth', wearing: ['hood up'] }, Judy: { position: 'booth', condition: ['sprained ankle', 'cut paw'] } } };
    const text = renderSheet(now, { previous: before });
    assert.doesNotMatch(text, /hood up/, 'an unchanged hood is not put before the reply');
    assert.doesNotMatch(text, /sprained ankle/);
    assert.match(text, /Judy: .*New condition: cut paw\./, 'what changed is still shown');
    assert.match(text, /Cade: Position: booth\. Restraints: none, free to move\. Holding: nothing\./);
    const standing = renderStanding(now);
    assert.match(standing, /Cade: wearing hood up\./);
    assert.match(standing, /Judy: condition: sprained ankle; cut paw\./);
    assert.match(renderSheet(now, { previous: null }), /Wearing: hood up\./, 'the first sheet shows everything');
    assert.match(renderSheet(now), /Wearing: hood up\./, 'without a previous sheet, everything is shown');
    assert.equal(renderStanding({ place: 'room', people: { Mira: { position: 'bed' } } }), '');
});

test('applyEdits replaces exact text and tidies the hole', () => {
    const reply = '*She grips the pencil off the desk, twisting it.* "Fine. I take it."';
    const out = applyEdits(reply, [{ find: '*She grips the pencil off the desk, twisting it.* ', replace: '', why: 'No desk or pencil exists here.' }]);
    assert.equal(out.text, '"Fine. I take it."');
    assert.equal(out.applied.length, 1);
});

test('applyEdits tolerates whitespace differences but never guesses', () => {
    const reply = 'She wipes her mouth\nwith the back of her wrist, glaring.';
    const ok = applyEdits(reply, [{ find: 'wipes her mouth with the back of her wrist', replace: 'wipes her mouth against her shoulder' }]);
    assert.equal(ok.text, 'She wipes her mouth against her shoulder, glaring.');
    const miss = applyEdits(reply, [{ find: 'snatches the collar', replace: '' }]);
    assert.equal(miss.text, reply);
    assert.equal(miss.skipped.length, 1);
});

test('applyEdits refuses to gut a reply', () => {
    const reply = 'She stands up and walks to the door, then opens it and steps outside into the rain.';
    const out = applyEdits(reply, [{ find: 'She stands up and walks to the door, then opens it and steps outside into the', replace: '' }]);
    assert.equal(out.text, reply);
    assert.equal(out.applied.length, 0);
    assert.match(out.skipped[0].reason, /most of the reply/);
});

test('tidy cleans stranded punctuation and empty emphasis', () => {
    assert.equal(tidy('*She nods.* ** "Yes , of course ."'), '*She nods.* "Yes, of course."');
});

test('dueRange waits for a full interval beyond the recent messages', () => {
    assert.equal(dueRange({ chatLength: 17, through: -1, interval: 12, keepRecent: 6 }), null);
    assert.deepEqual(dueRange({ chatLength: 18, through: -1, interval: 12, keepRecent: 6 }), { from: 0, to: 11 });
    assert.deepEqual(dueRange({ chatLength: 200, through: 11, interval: 12, keepRecent: 6 }), { from: 12, to: 51 });
});

test('dropFrom forgets chapters at or after an edited message', () => {
    const memory = normalizeMemory({ chapters: [{ from: 0, to: 11, summary: 'a' }, { from: 12, to: 23, summary: 'b' }], facts: ['x'] });
    assert.equal(memory.through, 23);
    dropFrom(memory, 15);
    assert.equal(memory.chapters.length, 1);
    assert.equal(memory.through, 11);
});

test('selectChapters keeps everything that fits, else the newest ones, whatever the latest messages say', () => {
    const chapters = [
        { from: 0, to: 9, summary: 'Mira stole the brass key from the warden and hid it in her boot. '.repeat(3), keywords: ['key', 'warden'] },
        { from: 10, to: 19, summary: 'They crossed the river on a ferry and argued about money. '.repeat(3), keywords: ['ferry', 'river'] },
        { from: 20, to: 29, summary: 'A storm trapped them in a barn where the cook told a long story. '.repeat(3), keywords: ['storm', 'barn'] },
    ];
    assert.equal(selectChapters(chapters, 'anything', 5000).length, 3);
    const picked = selectChapters(chapters, 'She reaches for the key in her boot.', 420);
    assert.deepEqual(picked.map(c => c.from), [10, 20]);
    assert.deepEqual(selectChapters(chapters, 'A storm and a barn.', 420), picked, 'the same every turn, so the prompt keeps its beginning');
});

test('renderMemory is empty until there is something to remember', () => {
    assert.equal(renderMemory(normalizeMemory(null), '', 2000), '');
    const text = renderMemory(normalizeMemory({ facts: ['Mira owes the ferryman a favour.'], chapters: [{ from: 0, to: 9, summary: 'They met at the docks.' }] }), '', 2000);
    assert.match(text, /Lasting facts:\n- Mira owes the ferryman a favour\./);
    assert.match(text, /Earlier in the story:\n- They met at the docks\./);
});

test('renderMemory can show only the chapters that end at or before a message', () => {
    const memory = normalizeMemory({
        facts: ['Mira owes the ferryman a favour.'],
        chapters: [{ from: 0, to: 9, summary: 'They met at the docks.' }, { from: 10, to: 19, summary: 'They crossed the river.' }, { from: 20, to: 29, summary: 'They reached the barn.' }],
    });
    const cut = renderMemory(memory, '', 2000, 19);
    assert.match(cut, /Earlier in the story:\n- They met at the docks\.\n- They crossed the river\.$/);
    assert.doesNotMatch(cut, /barn/);
    assert.equal(renderMemory(memory, '', 2000, -1), '[Memory of this story. All of this already happened and stays true.]\nLasting facts:\n- Mira owes the ferryman a favour.', 'nothing cut: the facts alone');
    assert.match(renderMemory(memory, '', 30, 19), /the most recent parts\):\n- They crossed the river\.$/, 'over budget: the newest of the cut chapters');
});

test('parseGate says YES unless the answer is clearly NO', () => {
    assert.equal(parseGate('NO'), false);
    assert.equal(parseGate(' no.'), false);
    assert.equal(parseGate('YES'), true);
    assert.equal(parseGate('NO, wait, YES'), false);
    assert.equal(parseGate('<think>hmm'), true);
    assert.equal(parseGate(''), true);
});

test('prompts carry the sheet, the cast and the reply', () => {
    const cast = { charName: 'Mira', userName: 'Tom', card: 'A caravan guide.' };
    const sheet = normalizeSheet({ place: 'camp', people: { Mira: { restraints: ['wrists tied'] } } });
    const check = buildCheck({ cast, sheet, context: [], reply: { index: 4, name: 'Mira', isUser: false, text: 'She waves.' } });
    assert.match(check.system, /continuity editor/);
    assert.match(check.user, /wrists tied/);
    assert.match(check.user, /\[#4 Mira \(character\)\]\nShe waves\./);
    assert.doesNotMatch(check.user, /MESSAGES AFTER THE REPLY/);
    const withNext = buildCheck({ cast, sheet, context: [], reply: { index: 4, name: 'Mira', isUser: false, text: 'She waves.' }, after: [{ index: 5, name: 'Tom', isUser: true, text: 'He waves back.' }] });
    assert.match(withNext.user, /THE REPLY TO CHECK:[\s\S]*MESSAGES AFTER THE REPLY[\s\S]*\[#5 Tom \(player\)\]\nHe waves back\./);
    const withStory = buildCheck({ cast, sheet, context: [], reply: { index: 4, name: 'Mira', isUser: false, text: 'She asks about Rook.' }, story: { facts: ['Rook is the warden who locked her up.'], chapters: ['Rook took her keys.'] } });
    assert.match(withStory.user, /STORY SO FAR[\s\S]*- Rook is the warden who locked her up\.\n- Earlier: Rook took her keys\./, 'the editor knows people who are not in the scene');
    assert.match(withStory.system, /People are never "made up" for being absent/);
    assert.match(withStory.system, /never make an action impossible/);
    const advance = buildAdvance({ cast, sheet: null, context: [], messages: [{ index: 0, name: 'Tom', isUser: true, text: 'He unties her.' }] });
    assert.match(advance.user, /There is no sheet yet/);
    assert.match(advance.user, /\[#0 Tom \(player\)\]/);
});
