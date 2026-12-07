// Cutting a reply into pieces to read aloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chunker, speakable, parseRegex } from '../src/core/speech.js';

const plain = { clean: s => speakable(s, {}) };

test('speakable follows the voice settings', () => {
    const text = '*She shifts on the bench.* "Ready when you are." ![x](y.png)';
    assert.equal(speakable(text, {}), 'She shifts on the bench. "Ready when you are."');
    assert.equal(speakable(text, { dialoguesOnly: true }), '"Ready when you are."');
    assert.equal(speakable(text, { passAsterisks: true }), '*She shifts on the bench.* "Ready when you are."');
    assert.equal(speakable('*She nods.* "One." *A pause.* "Two."', { quotedOnly: true }), '"One.". "Two."');
    assert.equal(speakable('Judy Hopps: Hello there.', { name: 'Judy Hopps' }), 'Hello there.');
    assert.equal(speakable('Hello <think>hidden</think> there', { skipTags: true }), 'Hello there');
    assert.equal(speakable('Keep ```code``` this', { skipCodeblocks: true }), 'Keep this');
    assert.equal(speakable('Say (softly) hello', { regex: parseRegex('/\\(.*?\\)/g') }), 'Say hello');
    assert.equal(speakable('* * *', {}), '', 'nothing but punctuation is not worth a request');
    assert.equal(speakable('*She only moves.*', { dialoguesOnly: true }), '');
});

test('the first piece comes out as soon as one short sentence is complete', () => {
    const c = new Chunker(plain);
    assert.deepEqual(c.push('"Ready." *She shifts on the be'), [], 'too short and the action is still open');
    assert.deepEqual(c.push('"Ready." *She shifts on the bench, testing the rope.* "But if'), ['"Ready." She shifts on the bench, testing the rope.']);
    assert.deepEqual(c.push('"Ready." *She shifts on the bench, testing the rope.* "But if you plan'), []);
});

test('when actions are simply read out, the first sentence goes out even inside an open action', () => {
    const c = new Chunker({ ...plain, strict: false });
    assert.deepEqual(c.push('*The pickaxe trembles in her hands as the hour runs out. Her back burns, but'), ['The pickaxe trembles in her hands as the hour runs out.']);
});

test('a sentence end at the very end of the text waits, in case it is still growing', () => {
    const c = new Chunker(plain);
    assert.deepEqual(c.push('She counts the coins slowly, all 3.'), []);
    assert.deepEqual(c.push('She counts the coins slowly, all 3.5 of them. Then'), ['She counts the coins slowly, all 3.5 of them.']);
});

test('later pieces are paragraph sized and nothing is lost or said twice', () => {
    const reply = '*She glances up, ears swiveling.*\n\n"Hey! You made it." *She waves you over to the bench and pats the seat beside her.* ' +
        '"I was starting to think you had forgotten about the drill entirely, which would have been a first for you."\n\n' +
        '*The gym is empty apart from the two of you.* "So. Rope or cuffs today?"';
    const c = new Chunker(plain);
    const pieces = [];
    for (let i = 1; i <= reply.length; i += 7) pieces.push(...c.push(reply.slice(0, i)));
    pieces.push(...c.push(reply, true));
    assert.equal(pieces[0], 'She glances up, ears swiveling.');
    assert.ok(pieces.length >= 3 && pieces.length <= 5, `got ${pieces.length} pieces`);
    assert.equal(pieces.join(' '), speakable(reply, {}));
    for (const p of pieces.slice(1, -1)) assert.ok(p.length >= 60, `piece too small: ${p}`);
});

test('with dialogue only, a cut never lands inside an action', () => {
    const clean = s => speakable(s, { dialoguesOnly: true });
    const reply = '*She walks to the window. She looks out for a long while. Then she turns back to the room and sighs.* "It is late." *She sits.* "We should go."';
    const c = new Chunker({ clean });
    const pieces = [];
    for (let i = 1; i <= reply.length; i += 5) pieces.push(...c.push(reply.slice(0, i)));
    pieces.push(...c.push(reply, true));
    assert.equal(pieces.join(' '), '"It is late." "We should go."');
});

test('a reply with no sentence end still comes out when it is finished', () => {
    const c = new Chunker(plain);
    assert.deepEqual(c.push('Hm'), []);
    assert.deepEqual(c.push('Hm', true), ['Hm']);
    assert.deepEqual(c.push('Hm', true), [], 'and only once');
});

test('one unbroken wall of text is still cut at sentence ends', () => {
    const sentence = 'She keeps talking about the road ahead and never once stops to close the quote she opened. ';
    const reply = '"' + sentence.repeat(12);
    const c = new Chunker(plain);
    const pieces = c.push(reply);
    assert.ok(pieces.length >= 2, 'an unclosed quote must not hold the whole reply back');
    for (const p of pieces) assert.ok(p.length < 700);
});

test('a continued reply starts speaking from where the new text begins', () => {
    const old = '"I already said this part."';
    const c = new Chunker({ ...plain, start: old.length });
    assert.deepEqual(c.push(old + ' "And this part is new, so it is the only part that should be read out."', true), ['"And this part is new, so it is the only part that should be read out."']);
});

test('when the voice is about to run dry, the next sentence goes out at once instead of waiting for a paragraph', () => {
    const start = '"I was ready a long time before you were." ';
    const more = 'She shifts her weight on the bench. Then she looks at the door for a while, counting the bolts';
    const patient = new Chunker(plain);
    assert.equal(patient.push(start + more).length, 1, 'only the opening piece: the rest is not paragraph sized yet');
    const hungry = new Chunker(plain);
    assert.deepEqual(hungry.push(start + more), ['"I was ready a long time before you were."']);
    assert.deepEqual(hungry.push(start + more, false, { eager: true }), ['She shifts her weight on the bench.'], 'one short sentence, as soon as it is complete');
    assert.deepEqual(hungry.push(start + more, false, { eager: true }), [], 'the unfinished sentence still waits');
});

test('an eager push takes one short piece and leaves the rest to be paragraph sized', () => {
    const text = '"Go." ' + 'She walks the length of the hall and back again without a word. '.repeat(8) + 'Then';
    const c = new Chunker(plain);
    c.push('"Go." She walks the length of the hall and back again without a word. She');
    const pieces = c.push(text, false, { eager: true });
    assert.ok(pieces.length >= 2);
    assert.ok(pieces[0].length < 80, 'the first of them is a single sentence');
    assert.ok(pieces[1].length >= 150, 'the next is back to paragraph size');
});

test('however eagerness comes and goes while a reply grows, every word is spoken once and in order', () => {
    const reply = '*Judy pushes the door shut with her heel and listens to the hall go quiet.* "Okay. We have maybe ten minutes before the watch changes."\n\n' +
        '*She crosses to the window and counts the guards in the yard twice, because the first count came out wrong.* "Four at the gate, two on the wall. ' +
        'That is two more than yesterday, and I do not like what that says about today."\n\n*She drops the curtain.* "So here is what we do. You take the stairs. I take the roof."';
    for (const pattern of [[true], [false], [true, false], [false, false, true], [true, true, false, false]]) {
        const c = new Chunker({ ...plain, strict: false });
        const pieces = [];
        let turn = 0;
        for (let i = 1; i <= reply.length; i += 9) pieces.push(...c.push(reply.slice(0, i), false, { eager: pattern[turn++ % pattern.length] }));
        pieces.push(...c.push(reply, true, { eager: pattern[turn % pattern.length] }));
        assert.equal(pieces.join(' '), speakable(reply, {}), `pattern ${pattern}`);
    }
});
