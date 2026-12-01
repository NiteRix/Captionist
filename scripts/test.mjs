/*
 * Tests the parts of Captionist that are pure arithmetic and text handling:
 * turning the engine's tokens into words, and words into captions.
 *
 * None of it needs Premiere, the speech engine or an audio file, so all of it runs on
 * every push. The chunker in particular decides how the captions actually
 * read, and it is the piece most likely to be tuned later.
 */
import { readFileSync, existsSync } from 'node:fs';
import fsMod from 'node:fs';
import osMod from 'node:os';
import pathMod from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import zlibMod from 'node:zlib';
import { createRequire } from 'node:module';
import { createPremiere, encodePng } from './fake-premiere.mjs';

let passed = 0, failed = 0;
async function testAsync(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); passed++; }
  catch (err) { console.error(`FAIL ${name}\n     ${err.message}`); failed++; }
}
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); passed++; }
  catch (err) { console.error(`FAIL ${name}\n     ${err.message}`); failed++; }
}

/* ---------------------------------------------------------------- harness */

function load(...files) {
  const sandbox = {
    Math, Number, String, Array, Object, JSON, Date, RegExp,
    Float32Array, Float64Array, Uint8Array, Uint16Array, DataView, ArrayBuffer,
    isFinite, isNaN, parseFloat, parseInt, console, setTimeout, Promise,
    navigator: { platform: 'Linux' },
    localStorage: { getItem: () => null, setItem: () => {} },
    XMLHttpRequest: function () {},
    process: { env: process.env },
    // Fonts reads real files, so give it a real filesystem.
    Env: {
      hasNode: () => true,
      isWindows: false,
      node: () => ({ fs: fsMod, os: osMod, path: pathMod })
    }
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  for (const f of files) {
    vm.runInContext(readFileSync(f, 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}

const { Chunker, Subtitles, Speech, Guard, Vocab, Png, Pop } = load(
  'extension/js/png.js',
  'extension/js/pop.js',
  'extension/js/speech.js',
  'extension/js/guard.js',
  'extension/js/vocab.js',
  'extension/js/chunker.js',
  'extension/js/subtitles.js'
);

// Values crossing a vm context keep that context's prototypes, so deepEqual
// would reject them on identity alone. Round-trip them into this realm first.
const plain = (v) => JSON.parse(JSON.stringify(v));

/** Builds evenly spaced words, 0.3 s each, from a sentence. */
function say(text, startAt = 0, per = 0.3) {
  return text.split(/\s+/).filter(Boolean).map((w, i) => ({
    text: w,
    start: startAt + i * per,
    end: startAt + i * per + per * 0.9,
    confidence: 1
  }));
}

/* ------------------------------------------------------------- chunker */

test('short form puts only a few words on screen', () => {
  const cues = Chunker.build(say('one two three four five six seven eight nine'), { preset: 'short' });
  assert.ok(cues.length >= 3, `expected several cues, got ${cues.length}`);
  for (const c of cues) {
    assert.ok(c.words.length <= 3, `cue has ${c.words.length} words, limit is 3`);
    assert.equal(c.lines.length, 1, 'short form is one line');
  }
});

test('long form packs more per cue than short form', () => {
  const words = say('the quick brown fox jumps over the lazy dog again and again today');
  const short = Chunker.build(words, { preset: 'short' });
  const long = Chunker.build(words, { preset: 'long' });
  assert.ok(long.length < short.length,
    `long form should use fewer cues (${long.length}) than short (${short.length})`);
  assert.ok(Chunker.stats(long).wordsPerCue > Chunker.stats(short).wordsPerCue);
});

test('a sentence ending breaks the cue', () => {
  const words = say('this is done. now something else entirely happens here');
  const cues = Chunker.build(words, { preset: 'long' });
  assert.ok(cues.length >= 2, 'the full stop should start a new cue');
  assert.ok(/done\.$/.test(cues[0].text), `first cue should end at the full stop, got "${cues[0].text}"`);
});

test('a long pause breaks the cue', () => {
  const a = say('before the pause', 0);
  const b = say('after the pause', 5);        // four-second gap
  const cues = Chunker.build(a.concat(b), { preset: 'long', splitOnPunctuation: false });
  assert.ok(cues.length >= 2, 'the gap should split the cues');
  assert.ok(cues[0].end <= cues[1].start, 'cues never overlap');
});

test('captions follow the sentence instead of scattering it', () => {
  // From a real report: "close that I" | "saw" | "I'm not going" | "crazy no x3".
  const w = (t, a, b) => ({ text: t, start: a, end: b, confidence: 0.95 });
  const words = [w('close', 9.0, 9.25), w('that', 9.25, 9.4), w('I', 9.42, 9.5), w('saw.', 9.7, 10.0),
    w("I'm", 11.2, 11.35), w('not', 11.35, 11.5), w('going', 11.5, 11.68), w('crazy,', 11.7, 12.1),
    w('no,', 12.2, 12.35), w('no,', 12.4, 12.55), w('no.', 12.6, 12.8)];
  const text = (preset) => plain(Chunker.build(words, { preset })).map((c) => c.text.replace(/\n/g, ' '));
  assert.deepEqual(text('long'), ['close that I saw.', "I'm not going crazy,", 'no, no, no.']);
  const short = text('short');
  assert.ok(!short.includes('saw.') && !short.includes('close that I'), `nothing stranded: ${JSON.stringify(short)}`);
  assert.ok(short.includes('I saw.'), JSON.stringify(short));
  assert.ok(short.includes('no, no, no.'), `the run of no's stays together: ${JSON.stringify(short)}`);
  assert.ok(short.every((t) => t.split(' ').length <= 3), 'short form still holds at most three words');
});

test('cues never overlap and never run backwards', () => {
  const cues = Chunker.build(say('a b c d e f g h i j k l m n o p'), { preset: 'short' });
  for (let i = 0; i < cues.length; i++) {
    assert.ok(cues[i].end > cues[i].start, `cue ${i} has a real duration`);
    if (i) { assert.ok(cues[i].start >= cues[i - 1].end, `cue ${i} starts after cue ${i - 1} ends`); }
  }
});

test('a very short word gets a readable minimum duration', () => {
  const cues = Chunker.build([{ text: 'hi', start: 0, end: 0.05, confidence: 1 }], { preset: 'long' });
  assert.equal(cues.length, 1);
  assert.ok(cues[0].end - cues[0].start >= 0.99, `held for ${(cues[0].end - cues[0].start).toFixed(2)}s`);
});

test('line limits are respected', () => {
  const cues = Chunker.build(say('alpha bravo charlie delta echo foxtrot golf hotel india'),
                             { preset: 'long', maxCharsPerLine: 20, maxLines: 2 });
  for (const c of cues) {
    assert.ok(c.lines.length <= 2, `cue wrapped to ${c.lines.length} lines`);
    for (const line of c.lines) {
      assert.ok(line.length <= 26, `line too long: "${line}"`);
    }
  }
});

test('widow control pulls a stranded short word back', () => {
  const words = say('keep these together ok', 0, 0.2);
  const withControl = Chunker.build(words, { preset: 'long', avoidWidows: true });
  const last = withControl[withControl.length - 1];
  assert.ok(last.words.length > 1 || withControl.length === 1,
    'a lone trailing short word should have been absorbed');
});

test('frame snapping lands every boundary on the grid', () => {
  const cues = Chunker.snapToFrames(Chunker.build(say('one two three four five six'), { preset: 'short' }), 30);
  for (const c of cues) {
    for (const t of [c.start, c.end]) {
      assert.ok(Math.abs(t * 30 - Math.round(t * 30)) < 1e-6, `${t} is not on a frame`);
    }
  }
});

test('no words means no cues, not a crash', () => {
  assert.deepEqual(plain(Chunker.build([], { preset: 'short' })), []);
  assert.deepEqual(plain(Chunker.build(null, { preset: 'long' })), []);
});

test('explicit settings override the preset', () => {
  const cues = Chunker.build(say('one two three four five six seven eight'),
                             { preset: 'long', maxWords: 2 });
  for (const c of cues) { assert.ok(c.words.length <= 2, `got ${c.words.length} words`); }
});

/* ------------------------------------------------------------ subtitles */

test('SRT timecodes use a comma and pad correctly', () => {
  assert.equal(Subtitles.stamp(0, ','), '00:00:00,000');
  assert.equal(Subtitles.stamp(61.5, ','), '00:01:01,500');
  assert.equal(Subtitles.stamp(3661.25, ','), '01:01:01,250');
});

test('SRT is numbered from one and blank-line separated', () => {
  const cues = Chunker.build(say('hello there world again'), { preset: 'short' });
  const srt = Subtitles.toSrt(cues);
  assert.ok(srt.startsWith('1\n'), 'first cue is numbered 1');
  assert.ok(srt.includes(' --> '), 'has a timecode arrow');
  const blocks = srt.trim().split('\n\n');
  assert.equal(blocks.length, cues.length, 'one block per cue');
});

test('VTT carries its header and uses a dot', () => {
  const vtt = Subtitles.toVtt(Chunker.build(say('one two'), { preset: 'short' }));
  assert.ok(vtt.startsWith('WEBVTT'), 'starts with the WEBVTT header');
  assert.ok(/\d\d:\d\d:\d\d\.\d\d\d/.test(vtt), 'uses a dot before milliseconds');
});

test('plain text splits into paragraphs on long gaps', () => {
  const cues = Chunker.build(say('first part here', 0).concat(say('second part here', 10)),
                             { preset: 'long' });
  const text = Subtitles.toText(cues, 1.5);
  assert.ok(text.includes('\n\n'), 'a ten-second gap should start a new paragraph');
});

/* ------------------------------------------------------- editing cues */

test('a spelling fix keeps every word timing untouched', () => {
  // The common case: same word count, so karaoke timing must not move at all.
  const cues = Chunker.build(say('their going to the shop'), { preset: 'long' });
  const before = cues[0].words.map(w => [w.start, w.end]);
  const after = Chunker.editText(cues[0], "they're going to the shop", { preset: 'long' });

  assert.equal(after.words.length, 5);
  assert.equal(after.words[0].text, "they're");
  assert.deepEqual(plain(after.words.map(w => [w.start, w.end])), plain(before),
    'timings should be carried across verbatim');
  assert.equal(after.edited, true);
  assert.equal(after.start, cues[0].start);
  assert.equal(after.end, cues[0].end);
});

test('adding or removing words redistributes across the same span', () => {
  const cues = Chunker.build(say('one two three'), { preset: 'long' });
  const cue = cues[0];
  const after = Chunker.editText(cue, 'one two three four five', { preset: 'long' });

  assert.equal(after.words.length, 5);
  assert.equal(after.start, cue.start, 'the cue still starts where it did');
  assert.equal(after.end, cue.end, 'and still ends where it did');
  assert.ok(after.words[0].start >= cue.start - 1e-9);
  assert.ok(after.words[4].end <= cue.end + 1e-9, 'no word runs past the cue');
  for (let i = 1; i < after.words.length; i++) {
    assert.ok(after.words[i].start >= after.words[i - 1].start, 'words stay in order');
  }
});

test('longer words get more of the span than shorter ones', () => {
  const cues = Chunker.build(say('a b'), { preset: 'long' });
  const after = Chunker.editText(cues[0], 'I extraordinarily', { preset: 'long' });
  const shortDur = after.words[0].end - after.words[0].start;
  const longDur = after.words[1].end - after.words[1].start;
  assert.ok(longDur > shortDur, 'the long word should hold the screen longer');
});

test('typed line breaks are respected, otherwise text is re-wrapped', () => {
  const cues = Chunker.build(say('alpha bravo charlie delta'), { preset: 'long' });
  const manual = Chunker.editText(cues[0], 'alpha bravo\ncharlie delta', { preset: 'long' });
  assert.deepEqual(plain(manual.lines), ['alpha bravo', 'charlie delta']);

  // Typing more than the shape allows wraps onto extra lines rather than
  // overflowing one line past the readable width.
  const auto = Chunker.editText(cues[0],
    'alpha bravo charlie delta echo foxtrot golf hotel', { preset: 'long', maxCharsPerLine: 20 });
  assert.ok(auto.lines.length >= 3, `expected to wrap past the 2-line preset, got ${auto.lines.length}`);
  for (const line of auto.lines) {
    assert.ok(line.length <= 22, `line too long after edit: "${line}"`);
  }
});

test('an edited cue still writes valid SRT', () => {
  const cues = Chunker.build(say('wun too three'), { preset: 'long' });
  cues[0] = Chunker.editText(cues[0], 'one two three', { preset: 'long' });
  const srt = Subtitles.toSrt(cues);
  assert.ok(srt.includes('one two three'), 'the correction should reach the file');
  assert.ok(!srt.includes('wun'), 'the original should not');
  assert.ok(srt.startsWith('1\n'));
});

test('editing to blank is refused by returning empty, not a broken cue', () => {
  const cues = Chunker.build(say('something here'), { preset: 'long' });
  const after = Chunker.editText(cues[0], '   ', { preset: 'long' });
  assert.equal(after.text, '');
  assert.deepEqual(plain(after.words), []);
  assert.equal(after.start, cues[0].start, 'timing is still intact for the caller to reject');
});

/* ------------------------------------------------- reading speed & timing */

/** Words at a fixed rate, with no pauses, so timing maths is predictable. */
function evenWords(text, from = 0, each = 0.25) {
  return text.split(/\s+/).map((w, i) => ({
    text: w, start: from + i * each, end: from + i * each + each * 0.8, confidence: 0.95
  }));
}

test('a dense caption is held long enough to read', () => {
  // 12 words in 3 seconds is far above any sane reading rate.
  const words = evenWords('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima', 0, 0.25);
  const cues = Chunker.build(words, { preset: 'long', maxCps: 10, maxWords: 99, maxDuration: 60 });
  for (const c of cues) {
    const chars = c.text.replace(/\n/g, ' ').length;
    assert.ok(chars / (c.end - c.start) <= 10.01,
      `${chars} chars in ${(c.end - c.start).toFixed(2)}s is ${(chars / (c.end - c.start)).toFixed(1)} cps`);
  }
});

test('turning the reading-speed cap off stops it extending cues', () => {
  const words = evenWords('alpha bravo charlie delta', 0, 0.2);
  const capped = Chunker.build(words, { preset: 'long', maxCps: 6, maxWords: 99 });
  const off = Chunker.build(words, { preset: 'long', maxCps: 0, maxWords: 99 });
  assert.ok(capped[0].end > off[0].end, 'the capped cue should be held longer');
});

test('the cap never pushes a cue over the one after it', () => {
  const words = evenWords('alpha bravo charlie delta echo foxtrot', 0, 0.2);
  const cues = Chunker.build(words, { preset: 'short', maxCps: 4, maxWords: 2 });
  for (let i = 0; i < cues.length - 1; i++) {
    assert.ok(cues[i].end <= cues[i + 1].start + 1e-9,
      `cue ${i} ends at ${cues[i].end} but ${i + 1} starts at ${cues[i + 1].start}`);
  }
});

test('a cue that cannot be slowed down is flagged rather than hidden', () => {
  // Two cues back to back leave no room to extend the first one into.
  const words = [
    { text: 'extraordinarily', start: 0, end: 0.2, confidence: 0.9 },
    { text: 'incomprehensible', start: 0.21, end: 0.4, confidence: 0.9 },
    { text: 'next', start: 0.42, end: 0.6, confidence: 0.9 }
  ];
  const cues = Chunker.build(words, { preset: 'short', maxWords: 2, maxCps: 12, minDuration: 0.05, leadOut: 0 });
  assert.ok(cues.some(c => c.fast), 'something here is unreadably fast and should say so');
});

test('captions lead in and out around the words', () => {
  const words = [{ text: 'hello', start: 5, end: 5.4, confidence: 0.9 }];
  const cues = Chunker.build(words, { preset: 'long', leadIn: 0.1, leadOut: 0.2, minDuration: 0, maxCps: 0 });
  assert.ok(Math.abs(cues[0].start - 4.9) < 1e-6, `start ${cues[0].start}`);
  assert.ok(cues[0].end >= 5.6 - 1e-6, `end ${cues[0].end}`);
});

test('padding never reaches back over the previous caption', () => {
  const words = [
    { text: 'one', start: 0, end: 1.0, confidence: 0.9 },
    { text: 'two', start: 1.02, end: 2.0, confidence: 0.9 }
  ];
  const cues = Chunker.build(words, { preset: 'long', maxWords: 1, leadIn: 0.5, leadOut: 0, minDuration: 0, maxCps: 0 });
  assert.ok(cues[1].start >= cues[0].start, 'the second cue must not start before the first');
  assert.ok(cues[1].start >= 1.0 - 1e-9, `second cue reached back to ${cues[1].start}`);
});

test('a few frames between captions is closed, a real pause is not', () => {
  const tight = Chunker.build([
    { text: 'one', start: 0, end: 0.5, confidence: 0.9 },
    { text: 'two', start: 0.6, end: 1.1, confidence: 0.9 }
  ], { preset: 'long', maxWords: 1, bridgeGap: 0.3, leadIn: 0, leadOut: 0, minDuration: 0, maxCps: 0 });
  assert.equal(tight[0].end, tight[1].start, 'a 0.1s gap should be closed');

  const loose = Chunker.build([
    { text: 'one', start: 0, end: 0.5, confidence: 0.9 },
    { text: 'two', start: 3.0, end: 3.5, confidence: 0.9 }
  ], { preset: 'long', maxWords: 1, bridgeGap: 0.3, leadIn: 0, leadOut: 0, minDuration: 0, maxCps: 0 });
  assert.ok(loose[0].end < loose[1].start - 1, 'a 2.5s pause is a pause');
});

/* -------------------------------------------------------------- confidence */

test('a cue carries the score of its least certain word', () => {
  const cues = Chunker.build([
    { text: 'certain', start: 0, end: 0.5, confidence: 0.99 },
    { text: 'doubtful', start: 0.5, end: 1.0, confidence: 0.21 }
  ], { preset: 'long' });
  assert.ok(Math.abs(cues[0].confidence - 0.21) < 1e-9, `got ${cues[0].confidence}`);
});

test('stats count doubtful cues against the given bar', () => {
  const cues = Chunker.build([
    { text: 'sure', start: 0, end: 0.5, confidence: 0.95 },
    { text: 'unsure', start: 2.0, end: 2.5, confidence: 0.3 }
  ], { preset: 'long', maxWords: 1 });
  assert.equal(Chunker.stats(cues, { lowConfidence: 0.6 }).uncertainCues, 1);
  assert.equal(Chunker.stats(cues, { lowConfidence: 0.1 }).uncertainCues, 0);
});

test('correcting a caption clears its doubt', () => {
  const cue = Chunker.build([
    { text: 'Their', start: 0, end: 0.5, confidence: 0.2 },
    { text: 'here', start: 0.5, end: 1.0, confidence: 0.9 }
  ], { preset: 'long' })[0];
  const fixed = Chunker.editText(cue, "They're here", { preset: 'long' });
  assert.equal(fixed.confidence, 1);
  assert.ok(fixed.words.every(w => w.confidence === 1));
});

/* ------------------------------------------------------- hallucination guard */

test('a looping phrase collapses to one copy', () => {
  const words = [];
  let t = 0;
  for (let i = 0; i < 6; i++) {
    for (const w of ['and', 'then']) { words.push({ text: w, start: t, end: t + 0.2, confidence: 0.9 }); t += 0.25; }
  }
  const { words: kept, removed } = Guard.collapseLoops(words);
  assert.equal(kept.length, 2, `kept ${kept.map(w => w.text).join(' ')}`);
  assert.equal(removed.length, 5);
});

test('a repeated word three times over is left alone', () => {
  const words = ['no', 'no', 'no'].map((text, i) => ({ text, start: i * 0.3, end: i * 0.3 + 0.2, confidence: 0.9 }));
  assert.equal(Guard.collapseLoops(words).words.length, 3);
});

test('real speech is not treated as a loop', () => {
  const words = evenWords('the cat sat on the mat and the dog watched');
  assert.equal(Guard.collapseLoops(words).words.length, words.length);
});

test('text over silence is dropped, text over speech is kept', () => {
  // Two seconds of tone, then two of near-silence.
  const rate = 16000;
  const pcm = new Float32Array(rate * 4);
  for (let i = 0; i < rate * 2; i++) { pcm[i] = Math.sin(i * 0.05) * 0.5; }
  for (let i = rate * 2; i < pcm.length; i++) { pcm[i] = (i % 7 - 3) * 1e-5; }
  const map = Speech.map(pcm, rate);

  const words = [
    { text: 'real', start: 0.4, end: 0.9, confidence: 0.9 },
    { text: 'speech', start: 1.0, end: 1.5, confidence: 0.9 },
    { text: 'Thank', start: 2.6, end: 3.0, confidence: 0.4 },
    { text: 'you', start: 3.0, end: 3.4, confidence: 0.4 }
  ];
  const { words: kept, removed } = Guard.clean(words, map, {});
  assert.deepEqual(plain(kept.map(w => w.text)), ['real', 'speech']);
  assert.equal(removed.length, 1);
  assert.match(removed[0].reason, /quiet|speech/);
});

test('with no speech map nothing is dropped for silence', () => {
  const words = evenWords('thank you for watching');
  assert.equal(Guard.clean(words, null, {}).words.length, 4);
});

test('the envelope finds the loud part and the quiet part', () => {
  const rate = 16000;
  const pcm = new Float32Array(rate);
  for (let i = 0; i < rate / 2; i++) { pcm[i] = Math.sin(i * 0.05) * 0.5; }
  const map = Speech.map(pcm, rate);
  assert.ok(Speech.quietFraction(map, 0, 0.4) < 0.1, 'the first half is speech');
  assert.ok(Speech.quietFraction(map, 0.6, 0.95) > 0.9, 'the second half is silence');
});

/* ------------------------------------------------------------- vocabulary */

test('a vocabulary list parses terms and rules', () => {
  const v = Vocab.parse('NiteRix\n# a comment\nnite rix -> NiteRix\nyou tube => YouTube\n');
  assert.deepEqual(plain(v.rules).map(r => r.from.join(' ')), ['nite rix', 'you tube']);
  assert.ok(v.terms.indexOf('NiteRix') >= 0);
  assert.ok(v.terms.indexOf('YouTube') >= 0, 'a rule target is also worth prompting with');
});

test('the prompt is a sentence, not a list', () => {
  const v = Vocab.parse('NiteRix\nCaptionist');
  assert.equal(Vocab.prompt(v), 'NiteRix, Captionist.');
  assert.equal(Vocab.prompt(Vocab.parse('')), '');
});

test('a two-word mistake becomes one word, keeping the span', () => {
  const words = [
    { text: 'on', start: 0, end: 0.3, confidence: 0.9 },
    { text: 'nite', start: 0.3, end: 0.6, confidence: 0.5 },
    { text: 'rix', start: 0.6, end: 1.0, confidence: 0.5 },
    { text: 'today', start: 1.0, end: 1.4, confidence: 0.9 }
  ];
  const { words: fixed, replacements } = Vocab.apply(words, Vocab.parse('nite rix -> NiteRix'));
  assert.deepEqual(plain(fixed.map(w => w.text)), ['on', 'NiteRix', 'today']);
  assert.equal(replacements.length, 1);
  assert.equal(fixed[1].start, 0.3);
  assert.equal(fixed[1].end, 1.0);
});

test('replacement keeps the punctuation the transcript had', () => {
  const words = [
    { text: 'nite', start: 0, end: 0.3, confidence: 0.5 },
    { text: 'rix,', start: 0.3, end: 0.6, confidence: 0.5 }
  ];
  const { words: fixed } = Vocab.apply(words, Vocab.parse('nite rix -> NiteRix'));
  assert.deepEqual(plain(fixed.map(w => w.text)), ['NiteRix,']);
});

test('matching ignores case and punctuation, and prefers the longer rule', () => {
  const words = evenWords('we went to new york city yesterday');
  const v = Vocab.parse('new york -> NY\nnew york city -> NYC');
  const { words: fixed } = Vocab.apply(words, v);
  assert.ok(fixed.map(w => w.text).indexOf('NYC') >= 0, fixed.map(w => w.text).join(' '));
});

test('find and replace rewrites every caption that matches', () => {
  const cues = Chunker.build(evenWords('kubernetes is fine but kubernetes is slow'),
    { preset: 'short', maxWords: 3 });
  const { cues: out, changed } = Vocab.replaceInCues(cues, 'kubernetes', 'K8s', { preset: 'short' });
  assert.ok(changed.length >= 2, `changed ${changed.length}`);
  assert.ok(out.every(c => c.text.indexOf('kubernetes') < 0));
  assert.equal(out[0].start, cues[0].start, 'timings must not move');
});

/* ------------------------------------------------------------- the pop */

const inflate = (b) => new Uint8Array(zlibMod.inflateSync(b));

test('the PNG reader handles every row filter', () => {
  const w = 37, h = 23, rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < rgb.length; i++) { rgb[i] = (i * 7 + (i >> 5)) & 255; }
  const img = Png.decode(new Uint8Array(encodePng(w, h, rgb)), inflate);
  assert.equal(img.width, w);
  assert.equal(img.height, h);
  for (let p = 0; p < w * h; p++) {
    for (let c = 0; c < 3; c++) {
      if (img.data[p * 4 + c] !== rgb[p * 3 + c]) { throw new Error(`pixel ${p} channel ${c} decoded wrong`); }
    }
  }
});

test('the PNG reader reads a real Chromium screenshot', () => {
  // Written by a real encoder, not ours - zlib levels and filters of its own choosing.
  const img = Png.decode(new Uint8Array(readFileSync('docs/screenshots/7-model-download.png')), inflate);
  assert.ok(img.width > 300 && img.height > 300, `${img.width}x${img.height}`);
});

test('the pop curve starts small, overshoots, and settles at full size', () => {
  const k = plain(Pop.curve(2.5));
  assert.equal(Pop.valueAt(k, 0), 70);
  assert.ok(Pop.valueAt(k, 1.5) > 100, 'it should overshoot');
  assert.equal(Pop.valueAt(k, 2.5), 100);
  assert.equal(Pop.valueAt(k, 10), 100);
});

async function popOn(opts, setup) {
  const p = createPremiere(opts);
  const v1 = p.addTrack(), v2 = p.addTrack();
  const footage = p.footage(v1, 0, 600);
  const spans = [[15, 75], [80, 140], [150, 230], [240, 290]];
  const caps = spans.map(([a, b]) => p.caption(v2, a, b));
  if (setup) { setup(p, caps, footage); }
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-pop-'));
  const log = [];
  let report = null, error = null;
  try {
    report = await Pop.run({ host: p.host, readFrame: Pop.fileReader(fsMod, zlibMod, { pollMs: 1 }), tempDir: dir,
                             framePath: (n) => pathMod.join(dir, n), settle: () => Promise.resolve(),
                             log: (m) => log.push(m) },
                           { cues: spans.map(([a, b]) => [a / 30, b / 30]), frames: 2.5 });
  } catch (e) { error = e; }
  return { p, caps, footage, report, error, log };
}

// local3600: the graphic's in-point reads 0, yet keys only land 3600 s on -
// what people have reported for stills. Distinct from 'media' only then.
for (const clock of ['media', 'sequence', 'local', 'local3600']) {
  await testAsync(`the pop finds Premiere's keyframe clock and is verified on the render (${clock})`, async () => {
    const { p, report, error, log } = await popOn({ trueClock: clock, graphicInPointSec: clock === 'local3600' ? 0 : 3600 });
    assert.ok(!error, error && error.message);
    assert.equal(report.status, 'verified', log.join('\n'));
    assert.equal(report.clock, clock);
    assert.equal(report.popped, 4);
    // Every caption, measured straight off the fake's renderer, not off the report.
    for (const start of [15, 80, 150, 240]) {
      const rest = p.captionBox(start + 30);
      const first = p.captionBox(start);
      assert.ok(Math.abs(100 * first.w / rest.w - 70) < 3, `caption at ${start} starts at ${Math.round(100 * first.w / rest.w)}%`);
      assert.ok(Math.abs(first.cy - rest.cy) < 0.01, 'the caption must grow in place, not slide');
    }
  });
}

await testAsync('keyframes that never render are caught and taken off again', async () => {
  // How Premiere 26 has been reported to behave with scripted keyframes.
  const { p, report, caps } = await popOn({ trueClock: 'none' });
  assert.equal(report.status, 'failed');
  assert.equal(report.popped, 0);
  for (const c of caps) {
    const scale = c.motion.props.find((x) => x.displayName === 'Scale');
    assert.equal(scale.keys, null, 'no keyframes may be left behind');
    assert.equal(scale.value, 100);
  }
});

await testAsync('a selection is popped instead of guessing', async () => {
  const { report, caps } = await popOn({ trueClock: 'media' }, (p, c) => { c[1].selected = true; });
  assert.equal(report.popped, 1);
  const untouched = caps[0].motion.props.find((x) => x.displayName === 'Scale');
  assert.equal(untouched.keys, null, 'an unselected caption must be left alone');
});

await testAsync('selected footage is never popped along with selected captions', async () => {
  const { report, footage } = await popOn({ trueClock: 'media' }, (p, c, f) => { c[2].selected = true; f.selected = true; });
  assert.equal(report.popped, 1);
  assert.equal(footage.motion.props.find((x) => x.displayName === 'Scale').keys, null);
});

await testAsync('Premiere 25.3 naming its frames "name.png.png" is handled', async () => {
  const { report } = await popOn({ trueClock: 'media', doublePng: true });
  assert.equal(report.status, 'verified');
});

await testAsync('without caption graphics it says what to do in Premiere', async () => {
  const p = createPremiere({});
  p.addTrack(); p.footage(0, 0, 300);
  let err = null;
  try { await Pop.run({ host: p.host, readFrame: async () => null, tempDir: '/tmp', framePath: (n) => '/tmp/' + n, log() {} }, { cueStarts: [1, 2] }); }
  catch (e) { err = e; }
  assert.match(err.message, /Upgrade Caption to Graphic/);
});

await testAsync('footage is never popped', async () => {
  const { footage, report } = await popOn({ trueClock: 'media' });
  assert.equal(report.status, 'verified');
  const scale = footage.motion.props.find((x) => x.displayName === 'Scale');
  assert.equal(scale.keys, null, 'the picture underneath must not be touched');
  const anchor = footage.motion.props.find((x) => x.displayName === 'Anchor Point');
  assert.deepEqual(plain(anchor.value), [0.5, 0.5]);
});


await testAsync('nothing on the timeline changes while a frame is still rendering', async () => {
  // Premiere may render an exported frame after the call returns. Moving the
  // playhead or switching a clip on or off under that render is the likely
  // crash, so this fake renders 30 ms late and counts any change made meanwhile.
  const { p, report, error } = await popOn({ trueClock: 'media', asyncExportMs: 30 });
  assert.ok(!error, error && error.message);
  assert.equal(report.status, 'verified');
  assert.equal(p.ops.maxInFlight, 1, `${p.ops.maxInFlight} exports were rendering at once`);
  assert.equal(p.ops.changedWhileRendering || 0, 0, 'the timeline was changed under a render');
});

await testAsync('the caption is shown again and the playhead put back, even on failure', async () => {
  const { p, caps, report } = await popOn({ trueClock: 'none' }, (pp) => { pp.host.popPlayer({ time: String(123 * pp.tpf) }); });
  assert.equal(report.status, 'failed');
  assert.ok(caps.every((c) => !c.disabled), 'a caption was left switched off');
  assert.equal(p.playerFrame, 123, 'the playhead was not put back');
});


await testAsync('Premiere 26 refusing to export frames still gets a pop, marked unchecked', async () => {
  // The exact failure from Premiere 26.0.1: exportFramePNG throws.
  const { p, report, error } = await popOn({ trueClock: 'media', exportThrows: true });
  assert.ok(!error, error && error.message);
  assert.equal(report.status, 'unchecked');
  assert.equal(report.popped, 4);
  // On the clock Premiere keeps keyframes on, the pop really renders.
  const rest = p.captionBox(150 + 30), first = p.captionBox(150);
  assert.ok(Math.abs(100 * first.w / rest.w - 70) < 3, `starts at ${Math.round(100 * first.w / rest.w)}%`);
});

await testAsync('a long clip that merely starts at 0:00 is not mistaken for a caption', async () => {
  // From a real log: one 35 s clip with no file behind it (a title, a nest)
  // was picked as "the caption graphic" because it started where a caption did.
  const p = createPremiere({});
  const v1 = p.addTrack(), v2 = p.addTrack();
  p.footage(v1, 0, 2010);
  p.caption(v2, 0, 1077);                     // 35.9 s, no media path
  let err = null;
  try {
    await Pop.run({ host: p.host, readFrame: async () => null, tempDir: '/tmp', framePath: (n) => '/tmp/' + n,
                    settle: () => Promise.resolve(), log() {} },
                  { cues: [[0, 1.2], [1.3, 2.9], [3.0, 4.4]] });
  } catch (e) { err = e; }
  assert.ok(err, 'it should have refused');
  assert.match(err.message, /Upgrade Caption to Graphic/);
});

await testAsync('upgraded captions are found by their start and end, even beside a long title', async () => {
  // Targeting only: the fake draws every graphic as the same white block, so
  // a title stacked over the captions would hide them from the render check.
  const p = createPremiere({});
  p.addTrack(); p.footage(0, 0, 600);
  const capTrack = p.addTrack(), titleTrack = p.addTrack();
  const spans = [[15, 75], [80, 140], [150, 230], [240, 290]];
  spans.forEach(([a, b]) => p.caption(capTrack, a, b));
  p.caption(titleTrack, 15, 1077);            // a title starting exactly where the first caption does
  const res = await p.host.popTargets({ cues: spans.map(([a, b]) => [a / 30, b / 30]) });
  assert.equal(res.targets.length, 4, 'only the four captions, not the long title');
  assert.ok(res.targets.every((t) => t.track === capTrack));
});

/* ------------------------------------------------------ Parakeet engine */


/** The real Env, TimelineAudio, Align and Parakeet, with a real Node behind them. */
function loadEngine() {
  const sandbox = {
    Math, Number, String, Array, Object, JSON, Date, RegExp, Promise, Error,
    Float32Array, Float64Array, Uint8Array, Uint16Array, Int16Array, DataView, ArrayBuffer, Buffer,
    isFinite, isNaN, parseFloat, parseInt, decodeURIComponent, console, setTimeout, clearTimeout,
    navigator: { platform: 'Linux' },
    localStorage: { getItem: () => null, setItem: () => {} },
    process,
    require: createRequire(import.meta.url)
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  for (const f of ['env', 'speech', 'timeline-audio', 'align', 'parakeet']) {
    vm.runInContext(readFileSync(`extension/js/${f}.js`, 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}
const E = loadEngine();

/** A speech map with loud hops exactly over the given [start, end] spans. */
function mapOf(spans, duration, hop = 0.01) {
  const db = new Float64Array(Math.ceil(duration / hop)).fill(-80);
  for (const [a, b] of spans) for (let h = Math.round(a / hop); h < Math.round(b / hop); h++) db[h] = -20;
  return { db, hop, threshold: -45, duration };
}

test('Parakeet tokens become words, with punctuation attached and the offset applied', () => {
  const w = plain(E.Align.words({
    tokens: [' Hel', 'lo', ',', ' wor', 'ld', '.'],
    timestamps: [0.0, 0.16, 0.32, 0.48, 0.64, 0.8],
    durations: [0.16, 0.16, 0.08, 0.16, 0.16, 0.56],
    ys_log_probs: [-0.01, -0.02, -0.01, -0.9, -0.01, -0.01]
  }, 10));
  assert.deepEqual(w.map((x) => x.text), ['Hello,', 'world.']);
  assert.equal(w[0].start, 10);
  assert.ok(Math.abs(w[1].start - 10.48) < 1e-9);
  // The full stop's 0.56 s is the pause after the word, not part of it.
  assert.ok(Math.abs(w[1].end - 10.8) < 1e-9, `world ends at ${w[1].end}`);
  assert.ok(w[1].confidence < 0.5 && w[0].confidence > 0.95, 'the least sure piece sets the word score');
});

test('a bare space token still starts a new word, and split UTF-8 bytes rejoin', () => {
  const w = plain(E.Align.words({
    tokens: [' caf', '<0xC3>', '<0xA9>', ' ', '<0xC3>', '<0xA0>', ' la'],
    timestamps: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
    durations: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]
  }));
  assert.deepEqual(w.map((x) => x.text), ['café', 'à', 'la']);
  assert.ok(Math.abs(w[1].start - 0.4) < 1e-9);
});

test('word edges next to a pause snap onto the voice', () => {
  const map = mapOf([[1.00, 1.40], [1.43, 1.90], [2.50, 3.00]], 4);
  const raw = [
    { text: 'one', start: 0.84, end: 1.40, confidence: 1 },   // model 160 ms early
    { text: 'two', start: 1.44, end: 2.08, confidence: 1 },   // runs 180 ms long
    { text: 'three', start: 2.56, end: 2.90, confidence: 1 }
  ];
  const w = plain(E.Align.snap(raw, map));
  assert.ok(Math.abs(w[0].start - 1.00) < 0.011, `start ${w[0].start}`);
  assert.ok(Math.abs(w[1].end - 1.90) < 0.011, `end ${w[1].end}`);
  assert.ok(Math.abs(w[2].start - 2.50) < 0.011 && Math.abs(w[2].end - 3.00) < 0.011);
  // 30 ms inside a phrase is not a pause: that boundary keeps the model's time.
  assert.equal(w[0].end, 1.40);
  assert.equal(w[1].start, 1.44);
  assert.equal(raw[0].start, 0.84, 'the input is left alone');
});

test('snapping never reaches past its window or across a neighbour', () => {
  const map = mapOf([[1.0, 1.5], [2.0, 2.5]], 3);
  // Model says 1.2 s, inside speech: the rise at 1.0 is beyond the 0.16 s
  // look-back, and the one at 2.0 is across voice, not silence. Left alone.
  const far = plain(E.Align.snap([{ text: 'x', start: 1.2, end: 1.45, confidence: 1 }], map));
  assert.equal(far[0].start, 1.2);
  const two = plain(E.Align.snap([
    { text: 'a', start: 1.02, end: 1.48, confidence: 1 },
    { text: 'b', start: 2.02, end: 2.48, confidence: 1 }
  ], map));
  assert.ok(two[0].end <= two[1].start);
  assert.ok(two.every((x) => x.end - x.start >= 0.05));
});

test('pauses are found under rumble and hum louder than the voice', () => {
  const rate = 16000, a = new Float32Array(rate * 4);
  let br = 0, seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  for (let i = 0; i < a.length; i++) {
    br = 0.999 * br + 0.02 * rnd();                       // deep rumble
    a[i] = 0.3 * br + 0.1 * Math.sin(2 * Math.PI * 50 * i / rate);   // and mains hum, twice the voice
    const t = i / rate;
    if ((t > 1 && t < 1.8) || (t > 2.5 && t < 3.2)) a[i] += 0.1 * Math.sin(2 * Math.PI * 700 * t) * Math.sin(2 * Math.PI * 4 * t);
  }
  const mean = (db, a0, b0) => { let t = 0, c = 0; for (let h = Math.round(a0 * 100); h < Math.round(b0 * 100); h++) { t += db[h]; c++; } return t / c; };
  const raw = E.Speech.envelope(a, rate), m = E.Speech.map(a, rate);
  const before = mean(raw, 1.1, 1.7) - mean(raw, 1.9, 2.4), after = mean(m.db, 1.1, 1.7) - mean(m.db, 1.9, 2.4);
  assert.ok(before < 4, `unfiltered, voice and pause are ${before.toFixed(1)} dB apart`);
  assert.ok(after > 10, `measured in the voice band they are ${after.toFixed(1)} dB apart`);
  // And that is enough for pinning, which judges pauses locally.
  const w = plain(E.Align.snap([{ text: 'one', start: 0.85, end: 1.8, confidence: 1 }, { text: 'two', start: 2.4, end: 3.2, confidence: 1 }], m));
  assert.ok(Math.abs(w[1].start - 2.5) < 0.06, `second phrase pinned to ${w[1].start}`);
});

test('the speech meter works at sample rates with an odd 10 ms hop', () => {
  const rate = 22050, a = new Float32Array(rate);
  for (let i = Math.floor(rate / 4); i < Math.floor(rate * 3 / 4); i++) a[i] = 0.5 * Math.sin(i * 0.05);
  const m = E.Speech.map(a, rate);
  assert.ok([...m.db].every((d) => Number.isFinite(d)), 'no NaN levels');
  assert.ok(E.Speech.quietFraction(m, 0.3, 0.7) < 0.05 && E.Speech.quietFraction(m, 0, 0.2) > 0.9);
});

test('the guard call in the panel keeps a word said five times', () => {
  const said = ['no', 'no', 'no', 'no', 'no'].map((t, i) => ({ text: t, start: i * 0.3, end: i * 0.3 + 0.25, confidence: 1 }));
  assert.equal(Guard.clean(said, null, {}).words.length, 1, 'the old Whisper rule would collapse them');
  assert.equal(Guard.clean(said, null, { loops: false }).words.length, 5);
  assert.ok(/loops: false/.test(readFileSync('extension/js/main.js', 'utf8')), 'main.js passes loops: false');
});

test('repeated words go into the captions exactly as they were said', () => {
  const said = ['No,', 'no,', 'no,', 'no.', 'I', 'said', 'no.'].map((t, i) => ({ text: t, start: i * 0.3, end: i * 0.3 + 0.25, confidence: 1 }));
  const kept = Guard.clean(said, null, { loops: false }).words;
  const text = plain(Chunker.build(kept, { preset: 'long' })).map((c) => c.text).join(' ').replace(/\s+/g, ' ');
  assert.equal(text, 'No, no, no, no. I said no.');
  assert.ok(!/x\d/.test(readFileSync('extension/js/main.js', 'utf8').match(/function rechunk[\s\S]*?\n  }/)[0]), 'nothing rewrites words when shaping');
});

test('pauses are found in a noisy stretch between quiet ones', () => {
  // 0-10 s and 20-30 s: silent room. 10-20 s: loud background at -30 dB,
  // well above the timeline-wide threshold, with a voice at -10 dB over it.
  const map = mapOf([[2, 3], [24, 25]], 30);
  for (let h = 1000; h < 2000; h++) map.db[h] = -30;
  for (let h = 1300; h < 1400; h++) map.db[h] = -10;
  const w = plain(E.Align.snap([{ text: 'loud', start: 12.84, end: 14.2, confidence: 1 }], map));
  assert.ok(Math.abs(w[0].start - 13.0) < 0.011, `start ${w[0].start}`);
  assert.ok(Math.abs(w[0].end - 14.0) < 0.011, `end ${w[0].end}`);
});

test('a word the model put early, inside a pause, moves through the silence to the voice', () => {
  const map = mapOf([[1.0, 1.5], [3.0, 3.5]], 5);
  // 0.45 s early, all of it silence: moved.
  const near = plain(E.Align.snap([{ text: 'a', start: 2.55, end: 3.4, confidence: 1 }], map));
  assert.ok(Math.abs(near[0].start - 3.0) < 0.011, `start ${near[0].start}`);
  // 0.9 s early: further than the engine is ever that wrong, so not trusted.
  const far = plain(E.Align.snap([{ text: 'b', start: 2.1, end: 3.4, confidence: 1 }], map));
  assert.equal(far[0].start, 2.1);
  // A sentence-final word the model let run 0.5 s into the pause is pulled back.
  const tail = plain(E.Align.snap([{ text: 'end.', start: 1.0, end: 2.0, confidence: 1 }], map));
  assert.ok(Math.abs(tail[0].end - 1.5) < 0.011, `end ${tail[0].end}`);
});

test('the timeline is cut only inside pauses, into pieces no longer than the limit', () => {
  // Two-second phrases with 0.4 s pauses, for five minutes.
  const spans = [];
  for (let t = 0.5; t < 299; t += 2.4) spans.push([t, t + 2]);
  const map = mapOf(spans, 300);
  const pieces = plain(E.Parakeet.plan(300, map));
  assert.ok(pieces.length >= 300 / E.Parakeet.PLAN.maxLen, `${pieces.length} pieces`);
  assert.equal(pieces[0].start, 0);
  assert.equal(pieces[pieces.length - 1].end, 300);
  for (let i = 0; i < pieces.length; i++) {
    assert.ok(pieces[i].end - pieces[i].start <= E.Parakeet.PLAN.maxLen + 1e-9);
    if (i) assert.equal(pieces[i].start, pieces[i - 1].end, 'no gaps, no overlaps');
    if (i) {
      const cut = pieces[i].start;
      assert.ok(!spans.some(([a, b]) => cut > a && cut < b), `cut at ${cut} lands inside a phrase`);
    }
  }
});

test('pieces with no speech at all are not sent to the engine', () => {
  const map = mapOf([[2, 10], [140, 150]], 200);
  const pieces = plain(E.Parakeet.plan(200, map));
  assert.ok(pieces.length >= 2);
  for (const p of pieces) {
    assert.ok((p.start < 10 && p.end > 2) || (p.start < 150 && p.end > 140), `silent piece ${p.start}-${p.end}`);
  }
});

test('only the engine\'s JSON lines are read as results', () => {
  const out = plain(E.Parakeet.parseOutput([
    'OfflineRecognizerConfig(...)',
    '{"lang": "", "text": " Hi.", "timestamps": [0.08], "durations": [0.24], "tokens":[" Hi."], "words": []}',
    '----',
    '{"lang": "", "text": "", "timestamps": [], "durations": [], "tokens":[], "words": []}'
  ]));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].tokens, [' Hi.']);
  assert.ok(E.Parakeet.supports('auto') && E.Parakeet.supports('de') && !E.Parakeet.supports('ar'));
});

/**
 * The real model is 650 MB; tests swap in four tiny files with their own
 * sizes and hashes, and put the real pins back afterwards.
 */
import cryptoMod from 'node:crypto';
import httpMod from 'node:http';
const TINY = {
  'encoder.int8.onnx': Buffer.from('encoder '.repeat(5000)),
  'decoder.int8.onnx': Buffer.from('decoder '.repeat(300)),
  'joiner.int8.onnx': Buffer.from('joiner '.repeat(200)),
  'tokens.txt': Buffer.from('<blk> 0\n\u2581the 1\n')
};
function tinyModel() {
  const saved = E.Parakeet.MODEL.map((f) => ({ ...f }));
  for (const f of E.Parakeet.MODEL) {
    f.size = TINY[f.name].length;
    f.sha256 = cryptoMod.createHash('sha256').update(TINY[f.name]).digest('hex');
  }
  return () => saved.forEach((v, i) => Object.assign(E.Parakeet.MODEL[i], v));
}

/** A model host: `broken` paths 404, `corrupt` ones serve the wrong bytes. */
async function modelServer({ broken = false, corrupt = [] } = {}) {
  const hits = [];
  const server = httpMod.createServer((req, res) => {
    const name = decodeURIComponent(req.url.replace(/^.*\//, ''));
    hits.push({ name, range: req.headers.range || '' });
    if (broken || !TINY[name]) { res.writeHead(404); res.end(); return; }
    let body = corrupt.includes(name) ? Buffer.alloc(TINY[name].length, 120) : TINY[name];
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (m) { body = body.subarray(Number(m[1])); res.writeHead(206, { 'Content-Length': body.length }); }
    else res.writeHead(200, { 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/m/`, hits, close: () => new Promise((r) => server.close(r)) };
}

await testAsync('the model downloads, checked, falling back to the second host', async () => {
  const restore = tinyModel();
  const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-dl-'));
  const dead = await modelServer({ broken: true }), good = await modelServer();
  const seen = [];
  try {
    assert.equal(E.Parakeet.findModel(root), null);
    const dir = await E.Parakeet.downloadModel(root, (f) => seen.push(f), [dead.url, good.url]);
    assert.equal(E.Parakeet.findModel(root), dir);
    for (const f of E.Parakeet.MODEL) assert.deepEqual(fsMod.readFileSync(pathMod.join(dir, f.name)), TINY[f.name]);
    assert.equal(dead.hits.length, 4, 'each file tried on the first host');
    assert.equal(seen[seen.length - 1], 1);
    assert.ok(seen.every((f) => f >= 0 && f <= 1));
    assert.ok(!fsMod.readdirSync(dir).some((n) => n.endsWith('.part')));
  } finally { restore(); await dead.close(); await good.close(); fsMod.rmSync(root, { recursive: true, force: true }); }
});

await testAsync('a half-downloaded file resumes; a corrupt one is refused, not installed', async () => {
  const restore = tinyModel();
  const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-dl-'));
  const dir = pathMod.join(root, 'models', E.Parakeet.MODEL_FOLDER);
  fsMod.mkdirSync(dir, { recursive: true });
  const enc = TINY['encoder.int8.onnx'];
  fsMod.writeFileSync(pathMod.join(dir, 'encoder.int8.onnx.part'), enc.subarray(0, 12345));
  const host = await modelServer();
  try {
    await E.Parakeet.downloadModel(root, null, [host.url]);
    assert.ok(host.hits.find((h) => h.name === 'encoder.int8.onnx').range === 'bytes=12345-', 'resumed from the partial file');
    assert.deepEqual(fsMod.readFileSync(pathMod.join(dir, 'encoder.int8.onnx')), enc);
  } catch (e) { restore(); throw e; } finally { await host.close(); }

  fsMod.rmSync(pathMod.join(dir, 'joiner.int8.onnx'));
  const bad = await modelServer({ corrupt: ['joiner.int8.onnx'] });
  try {
    await assert.rejects(E.Parakeet.downloadModel(root, null, [bad.url]), /joiner\.int8\.onnx.*checksum/);
    assert.ok(!fsMod.existsSync(pathMod.join(dir, 'joiner.int8.onnx')), 'a bad file is never put in place');
    assert.equal(E.Parakeet.findModel(root), null);
  } finally { restore(); await bad.close(); fsMod.rmSync(root, { recursive: true, force: true }); }
});

test('the model pins agree everywhere they are written down', () => {
  const iss = readFileSync('installer/windows/captionist-setup.iss', 'utf8');
  const sh = readFileSync('scripts/fetch-engine.sh', 'utf8');
  let total = 0;
  for (const f of E.Parakeet.MODEL) {
    total += f.size;
    assert.ok(sh.includes(f.sha256), `fetch-engine.sh lacks ${f.name}'s hash`);
    const line = iss.split('\n').find((l) => l.includes("'" + f.name + "'"));
    assert.ok(line && line.includes(f.sha256) && line.includes(String(f.size)), `the installer pins ${f.name} differently`);
  }
  assert.equal(total, E.Parakeet.MODEL_BYTES);
  for (const src of E.Parakeet.SOURCES) assert.ok(iss.includes(src), `the installer does not use ${src}`);
});

/**
 * Stands in for sherpa-onnx-offline: same arguments, same output contract.
 * It "hears" each tone burst in the WAV pieces it is given as a word, and
 * reports it 0.16 s early - the way the real model tends to - so the test
 * also proves the absolute times survive the cutting and get snapped back.
 */
function fakeEngine(dir) {
  const file = pathMod.join(dir, 'sherpa-onnx-offline');
  fsMod.writeFileSync(file, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const need = ['--encoder=', '--decoder=', '--joiner=', '--tokens='];
for (const n of need) {
  const a = args.find((x) => x.startsWith(n));
  if (!a || !fs.existsSync(a.slice(n.length))) { console.error('missing ' + n); process.exit(1); }
}
if (!args.includes('--model-type=nemo_transducer')) { console.error('wrong model type'); process.exit(1); }
console.error('recognizer created in 1.234 s');
const files = args.filter((a) => !a.startsWith('--'));
fs.appendFileSync(process.env.FAKE_LOG, files.length + '\\n');
for (const f of files) {
  const b = fs.readFileSync(f);                       // relative: run from the pieces' folder
  const rate = b.readUInt32LE(24), n = (b.length - 44) / 2;
  const tokens = [], ts = [], ds = [];
  let on = -1, k = 0, burst = 0;
  const drop = process.env.FAKE_DROP && n / rate > 10;   // skip a sentence in every long piece
  for (let i = 0; i <= n; i += 80) {
    const v = i < n ? Math.abs(b.readInt16LE(44 + i * 2)) : 0;
    let loud = false;
    for (let j = i; j < Math.min(n, i + 80); j++) if (Math.abs(b.readInt16LE(44 + j * 2)) > 3000) { loud = true; break; }
    if (loud && on < 0) on = i;
    if (!loud && on >= 0) {
      const s = Math.max(0, on / rate - 0.16), e = i / rate;
      if (drop && ++burst === 3) { on = -1; continue; }
      tokens.push(' w' + (k++), '.'); ts.push(+s.toFixed(2), +(e - 0.08).toFixed(2)); ds.push(+(e - s - 0.08).toFixed(2), 0.4);
      on = -1;
    }
  }
  console.error(f);
  console.log(JSON.stringify({ lang: '', text: '', timestamps: ts, durations: ds, tokens, ys_log_probs: tokens.map(() => -0.05), words: [] }));
  console.error('----');
}
`);
  fsMod.chmodSync(file, 0o755);
  return file;
}

await testAsync('the built-in engine runs end to end: cut, decode, reassemble, snap', async () => {
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-test-'));
  const model = pathMod.join(dir, 'models', E.Parakeet.MODEL_FOLDER);
  fsMod.mkdirSync(model, { recursive: true });
  const restore = tinyModel();
  for (const f of E.Parakeet.MODEL) fsMod.writeFileSync(pathMod.join(model, f.name), TINY[f.name]);
  assert.equal(E.Parakeet.findModel(dir), model);
  const binary = fakeEngine(dir);
  process.env.FAKE_LOG = pathMod.join(dir, 'calls.log');

  // 100 s of tone bursts ("words") with pauses between them.
  const rate = 16000, truth = [];
  const samples = new Float32Array(rate * 100);
  for (let t = 0.73; t < 98; t += 1.37) {
    const len = 0.31 + (truth.length % 5) * 0.07;
    truth.push([t, t + len]);
    for (let i = Math.round(t * rate); i < Math.round((t + len) * rate); i++) samples[i] = 0.5 * Math.sin(i * 0.11);
  }
  const speech = E.Speech.map(samples, rate);
  const seen = [];
  const before = new Set(fsMod.readdirSync(osMod.tmpdir()));
  // Relative paths, as a portable copy might pass, while the tool itself runs
  // from the folder holding the pieces.
  const home = process.cwd();
  process.chdir(dir);
  let res;
  try {
    res = await E.Parakeet.transcribe({
      binary: './sherpa-onnx-offline', modelDir: pathMod.join('models', E.Parakeet.MODEL_FOLDER),
      samples, rate, speech, threads: 2, plan: { groupSeconds: 50 }
    }, (f) => seen.push(f));
  } finally { process.chdir(home); }

  const words = plain(E.Align.snap(res.words, speech));
  assert.equal(words.length, truth.length, `${words.length} words for ${truth.length} bursts`);
  assert.ok(res.pieces >= 3, `${res.pieces} pieces`);
  assert.ok(fsMod.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').length >= 2, 'batched into several runs');
  let worst = 0;
  words.forEach((w, i) => { worst = Math.max(worst, Math.abs(w.start - truth[i][0]), Math.abs(w.end - truth[i][1])); });
  assert.ok(worst < 0.02, `worst edge off by ${worst.toFixed(3)} s`);
  assert.ok(words.every((w) => /^w\d+\.$/.test(w.text)), 'full stops attach to their word');
  assert.equal(seen[seen.length - 1], 1);
  assert.ok(seen.every((f, i) => !i || f >= seen[i - 1]), 'progress only moves forward');
  const left = fsMod.readdirSync(osMod.tmpdir()).filter((n) => n.startsWith('captionist-parakeet-') && !before.has(n));
  assert.equal(left.length, 0, 'temporary pieces are cleaned up');
  restore();
  fsMod.rmSync(dir, { recursive: true, force: true });
});

await testAsync('a sentence the engine skips is re-read on its own and recovered', async () => {
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-test-'));
  const model = pathMod.join(dir, 'models', E.Parakeet.MODEL_FOLDER);
  fsMod.mkdirSync(model, { recursive: true });
  const restore = tinyModel();
  for (const f of E.Parakeet.MODEL) fsMod.writeFileSync(pathMod.join(model, f.name), TINY[f.name]);
  const binary = fakeEngine(dir);
  process.env.FAKE_LOG = pathMod.join(dir, 'calls.log');
  process.env.FAKE_DROP = '1';
  const rate = 16000, truth = [], samples = new Float32Array(rate * 80);
  for (let t = 0.6; t < 78; t += 1.4) {
    truth.push([t, t + 0.7]);
    for (let i = Math.round(t * rate); i < Math.round((t + 0.7) * rate); i++) samples[i] = 0.5 * Math.sin(i * 0.11);
  }
  try {
    const speech = E.Speech.map(samples, rate);
    const res = await E.Parakeet.transcribe({ binary, modelDir: model, samples, rate, speech, threads: 2 });
    assert.ok(res.rescued >= 3, `${res.rescued} stretches re-read`);
    assert.equal(res.rescuedWords, res.rescued, 'each skipped sentence comes back');
    const words = plain(E.Align.snap(res.words, speech));
    assert.equal(words.length, truth.length, `${words.length} words for ${truth.length} bursts`);
    words.forEach((w, i) => {
      assert.ok(Math.abs(w.start - truth[i][0]) < 0.02 && Math.abs(w.end - truth[i][1]) < 0.02, `word ${i} at ${w.start}-${w.end}`);
      if (i) assert.ok(w.start >= words[i - 1].end, 'in order, no overlaps');
    });
  } finally {
    delete process.env.FAKE_DROP;
    restore();
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});

test('only clear speech with no words in it is re-read', () => {
  const map = mapOf([[1, 2], [3, 3.3], [5, 6], [10, 80]], 90);
  const words = [{ text: 'a', start: 1.1, end: 1.9 }];
  const miss = plain(E.Parakeet.missedSpeech(words, map, 90));
  // [1,2] has a word and [3,3.3] is too short to be a sentence. [5,6] is a
  // sentence with nothing heard in it.
  const sentence = miss.find((m) => Math.abs(m.speechStart - 5) < 0.011 && Math.abs(m.speechEnd - 6) < 0.011);
  assert.ok(sentence, JSON.stringify(miss));
  assert.ok(sentence.start < 5 && sentence.end > 6, 'padded either side');
  // [10,80] never goes quiet, so it is found as a long gap between words
  // that is mostly sound, and re-read in pieces no longer than usual.
  const rest = miss.filter((m) => m !== sentence);
  assert.ok(rest.length >= 3, JSON.stringify(rest));
  assert.ok(rest.every((m) => m.end - m.start <= E.Parakeet.PLAN.maxLen + 1e-9));
  for (let t = 10.5; t < 80; t += 1) assert.ok(rest.some((m) => m.start <= t && m.end >= t), `${t} s is not re-read`);
  assert.ok(!rest.some((m) => m.start > 80.5), 'nothing past the sound');
  // A quiet gap is not re-read: nobody is talking in it.
  const quiet = plain(E.Parakeet.missedSpeech([{ text: 'a', start: 1, end: 2 }, { text: 'b', start: 30, end: 31 }], mapOf([[1, 2], [30, 31]], 40), 40));
  assert.equal(quiet.length, 0);
});

await testAsync('a sentence lost under background voices is found by the gap between words', async () => {
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-test-'));
  const model = pathMod.join(dir, 'models', E.Parakeet.MODEL_FOLDER);
  fsMod.mkdirSync(model, { recursive: true });
  const restore = tinyModel();
  for (const f of E.Parakeet.MODEL) fsMod.writeFileSync(pathMod.join(model, f.name), TINY[f.name]);
  const binary = fakeEngine(dir);
  process.env.FAKE_LOG = pathMod.join(dir, 'calls.log');
  process.env.FAKE_DROP = '1';
  // Words as loud bursts over a constant murmur that never drops below the
  // speech threshold, so there is no pause anywhere.
  const rate = 16000, truth = [], samples = new Float32Array(rate * 60);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.05 * Math.sin(i * 0.37);
  for (let t = 0.6; t < 58; t += 1.4) {
    truth.push([t, t + 0.7]);
    for (let i = Math.round(t * rate); i < Math.round((t + 0.7) * rate); i++) samples[i] = 0.5 * Math.sin(i * 0.11);
  }
  try {
    const speech = E.Speech.map(samples, rate);
    const res = await E.Parakeet.transcribe({ binary, modelDir: model, samples, rate, speech, threads: 2, plan: { minGap: 1.5 } });
    assert.ok(res.rescuedWords >= 2, `${res.rescuedWords} words recovered`);
    assert.equal(res.words.length, truth.length, `${res.words.length} words for ${truth.length}`);
  } finally {
    delete process.env.FAKE_DROP;
    restore();
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync('an engine that answers for too few pieces is an error, not missing captions', async () => {
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'captionist-test-'));
  const bin = pathMod.join(dir, 'engine');
  fsMod.writeFileSync(bin, '#!/bin/sh\necho \'{"tokens":[],"timestamps":[],"durations":[]}\'\n');
  fsMod.chmodSync(bin, 0o755);
  const samples = new Float32Array(16000 * 60).map((_, i) => (Math.floor(i / 8000) % 3 ? 0.5 * Math.sin(i * 0.1) : 0));
  await assert.rejects(E.Parakeet.transcribe({
    binary: bin, modelDir: dir, samples, rate: 16000, speech: E.Speech.map(samples, 16000)
  }), /answered for 1 of \d/);
  fsMod.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------ nested sequences */

/** A Premiere project with nested sequences, just enough for getSequenceInfo. */
function nestProject() {
  const TPS = 254016000000, T = (sec) => ({ ticks: String(Math.round(sec * TPS)), seconds: sec });
  let node = 0;
  const seqs = [];
  const media = (path) => ({ nodeId: 'm' + (++node), isSequence: () => false, getMediaPath: () => path });
  function sequence(name) {
    const tracks = [];
    const seq = {
      name, sequenceID: 's' + (++node), timebase: String(TPS / 30), end: T(0),
      projectItem: { nodeId: 'n' + node, isSequence: () => true, getMediaPath: () => '' },
      get audioTracks() {
        const a = tracks.map((t) => { const c = t.clips.slice(); c.numItems = c.length; return { name: t.name, isMuted: () => t.muted, clips: c }; });
        a.numTracks = a.length; return a;
      },
      videoTracks: Object.assign([], { numTracks: 0 }),
      track(muted = false) { const t = { name: 'A' + (tracks.length + 1), muted, clips: [] }; tracks.push(t); return t; },
      add(track, { start, end, inPoint = 0, speed = 1, item, name = 'clip' }) {
        track.clips.push({ name, start: T(start), end: T(end), inPoint: T(inPoint), outPoint: T(inPoint + (end - start) * speed),
                           projectItem: item, getSpeed: () => speed, disabled: false });
        const e = Number(seq.end.ticks) / TPS; if (end > e) seq.end = T(end);
      }
    };
    seqs.push(seq);
    return seq;
  }
  const project = { sequences: seqs, activeSequence: null };
  Object.defineProperty(seqs, 'numSequences', { get: () => seqs.length });
  const sandbox = { JSON, Math, Number, String, Array, Date, isNaN, isFinite, parseFloat, Object, $: {}, app: { version: '26.0', project } };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync('extension/jsx/Captionist.jsx', 'utf8'), sandbox, { filename: 'Captionist.jsx' });
  return { sequence, media, project, info: () => JSON.parse(sandbox.$.captionist.getSequenceInfo('{}')) };
}

test('audio inside a nested sequence is found and placed on the timeline', () => {
  const p = nestProject();
  const nest = p.sequence('Dialogue nest');
  const a = nest.track(), muted = nest.track(true);
  nest.add(a, { start: 0, end: 12, inPoint: 100, item: p.media('/m/interview.wav'), name: 'interview' });
  nest.add(a, { start: 13, end: 30, inPoint: 0, item: p.media('/m/pickup.wav'), name: 'pickup' });
  nest.add(muted, { start: 0, end: 30, item: p.media('/m/scratch.wav') });
  const main = p.sequence('Edit');
  const t = main.track();
  main.add(t, { start: 0, end: 40, item: p.media('/m/noise-bed.wav'), name: 'room tone' });
  const t2 = main.track();
  // The nest sits at 10-20 s, trimmed to start 5 s into itself.
  main.add(t2, { start: 10, end: 20, inPoint: 5, item: nest.projectItem, name: 'Dialogue nest' });
  p.project.activeSequence = main;

  const info = p.info();
  const clips = info.audioTracks[1].clips;
  assert.equal(clips.length, 2, JSON.stringify(clips));
  const [iv, pu] = clips;
  assert.equal(iv.mediaPath, '/m/interview.wav');
  assert.ok(Math.abs(iv.start - 10) < 1e-6 && Math.abs(iv.end - 17) < 1e-6, `${iv.start}-${iv.end}`);
  assert.ok(Math.abs(iv.inPoint - 105) < 1e-6, 'starts 5 s into the interview file');
  assert.equal(pu.mediaPath, '/m/pickup.wav');
  assert.ok(Math.abs(pu.start - 18) < 1e-6 && Math.abs(pu.end - 20) < 1e-6, 'trimmed to where the nest ends');
  assert.ok(!clips.some((c) => c.mediaPath === '/m/scratch.wav'), 'a muted track inside the nest stays muted');
  assert.equal(info.warnings.length, 0, info.warnings.join('; '));
  assert.ok(info.log.some((l) => /Nested sequence "Dialogue nest": 2 audio clip/.test(l)));
});

test('a nest inside a nest, sped up, still lands on the right frames', () => {
  const p = nestProject();
  const inner = p.sequence('inner');
  inner.add(inner.track(), { start: 2, end: 8, inPoint: 0, item: p.media('/m/vo.wav') });
  const middle = p.sequence('middle');
  middle.add(middle.track(), { start: 1, end: 11, inPoint: 0, item: inner.projectItem });
  const main = p.sequence('main');
  // middle played at 2x from 4 s on the main timeline: middle time m -> main 4 + m / 2.
  main.add(main.track(), { start: 4, end: 9, inPoint: 0, speed: 2, item: middle.projectItem });
  p.project.activeSequence = main;
  const [c] = p.info().audioTracks[0].clips;
  // vo.wav plays in inner 2-8 -> middle 3-9 -> main 5.5-8.5, at 2x.
  assert.equal(c.mediaPath, '/m/vo.wav');
  assert.ok(Math.abs(c.start - 5.5) < 1e-6 && Math.abs(c.end - 8.5) < 1e-6, `${c.start}-${c.end}`);
  assert.ok(Math.abs(c.inPoint - 0) < 1e-6 && Math.abs(c.speed - 2) < 1e-6);
});

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
