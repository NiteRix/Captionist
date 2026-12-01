/*
 * Runs the real built-in engine through the panel's own code - the same
 * parakeet.js, align.js and env.js that ship - on the model's test clips.
 *
 *   node scripts/smoke-engine.mjs ENGINE_DIR TEST_DIR [--copy-to-unicode-path]
 *
 * ENGINE_DIR holds bin/ and models/ exactly as they go into the installer.
 * This is what proves the command line, the output parsing, the cutting into
 * pieces and the time offsets all hold on the platform being shipped, rather
 * than only against the stand-in the unit tests use.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const [engineDir, testDir] = process.argv.slice(2).map((p) => path.resolve(p));
const unicode = process.argv.includes('--copy-to-unicode-path');
const REPO = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const sandbox = {
  Math, Number, String, Array, Object, JSON, Date, RegExp, Promise, Error,
  Float32Array, Float64Array, Uint8Array, Uint16Array, Int16Array, DataView, ArrayBuffer, Buffer,
  isFinite, isNaN, parseFloat, parseInt, decodeURIComponent, console, setTimeout, clearTimeout,
  navigator: { platform: process.platform }, localStorage: { getItem: () => null, setItem: () => {} },
  process, require: createRequire(import.meta.url)
};
sandbox.window = sandbox;
vm.createContext(sandbox);
for (const f of ['env', 'speech', 'timeline-audio', 'align', 'parakeet']) {
  vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/js', f + '.js'), 'utf8'), sandbox, { filename: f });
}
const { Parakeet, Align, Speech } = sandbox;

function fail(msg) { console.error('FAIL ' + msg); process.exit(1); }
function readWav(p) {
  const b = fs.readFileSync(p);
  let off = 12, data = null, rate = 16000, bits = 16, ch = 1;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(off + 10); rate = b.readUInt32LE(off + 12); bits = b.readUInt16LE(off + 22); }
    if (id === 'data') { data = b.subarray(off + 8, off + 8 + size); }
    off += 8 + size + (size & 1);
  }
  if (bits !== 16) fail(`${p}: expected 16-bit PCM`);
  const n = data.length / 2 / ch, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = data.readInt16LE(i * 2 * ch) / 32768;
  return { samples: out, rate };
}
const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

let root = engineDir;
if (unicode) {
  // A user folder with a non-ASCII name: the engine must still find its files.
  root = path.join(os.tmpdir(), 'Zoë café', 'com.niterix.captionist');
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(engineDir, root, { recursive: true });
  console.log('engine copied to ' + root);
}
const exe = path.join(root, 'bin', process.platform === 'win32' ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline');
const model = Parakeet.findModel(root);
if (!fs.existsSync(exe)) fail('no engine at ' + exe);
if (!model) fail('model files missing under ' + root);

const tmpBefore = new Set(fs.readdirSync(os.tmpdir()));

async function run(samples, rate, groupSeconds, threads) {
  const speech = Speech.map(samples, rate);
  const t0 = Date.now();
  const res = await Parakeet.transcribe({ binary: exe, modelDir: model, samples, rate, speech,
                                          threads: threads || Math.max(1, os.cpus().length - 1),
                                          plan: groupSeconds ? { groupSeconds } : undefined });
  return { ...res, words: Align.snap(res.words, speech), secs: (Date.now() - t0) / 1000 };
}

// 1 - one clip per language: the right words, in order, inside the clip.
const expect = {
  en: 'Ask not what your country can do for you, ask what you can do for your country.',
  de: 'Alles hat ein Ende, nur die Wurst hat zwei.'
};
const ref = {};
for (const [lang, text] of Object.entries(expect)) {
  const { samples, rate } = readWav(path.join(testDir, lang + '.wav'));
  const r = await run(samples, rate);
  const got = r.words.map((w) => w.text).join(' ');
  console.log(`${lang}: "${got}"  (${r.secs.toFixed(1)} s)`);
  console.log('    ' + r.words.map((w) => `${w.text}@${w.start.toFixed(2)}-${w.end.toFixed(2)}`).join(' '));
  if (r.words.map((w) => norm(w.text)).join(' ') !== text.split(' ').map(norm).join(' ')) fail(`${lang}: expected "${text}"`);
  r.words.forEach((w, i) => {
    if (!(w.end > w.start)) fail(`${lang}: "${w.text}" has no duration`);
    if (i && w.start < r.words[i - 1].end - 1e-6) fail(`${lang}: "${w.text}" overlaps the word before`);
    if (w.end > samples.length / rate + 0.05) fail(`${lang}: "${w.text}" ends after the clip`);
  });
  ref[lang] = { samples, rate, first: r.words[0].start };
}

// 2 - a long timeline: the English clip twenty times with 1.3 s pauses. It is
// cut into several pieces and decoded in several runs, and every repetition
// must still land at the right absolute time.
const { samples: one, rate } = ref.en;
const gap = Math.round(1.3 * rate), reps = 20;
const long = new Float32Array((one.length + gap) * reps);
for (let k = 0; k < reps; k++) long.set(one, k * (one.length + gap));
const want = expect.en.split(' ').map(norm).join(' ');
const period = (one.length + gap) / rate;
let failed = false;
for (const threads of [Math.max(1, os.cpus().length - 1), 1]) {
  const r = await run(long, rate, 40, threads);
  console.log(`long, ${threads} thread(s): ${(long.length / rate).toFixed(1)} s in ${r.pieces} pieces, ${r.words.length} words, ${r.secs.toFixed(1)} s`);
  if (r.pieces < 3) fail('expected the long timeline to be cut into several pieces');
  // Each repetition on its own, so a loss says exactly what went and where.
  let worst = 0;
  for (let k = 0; k < reps; k++) {
    const from = k * period, to = from + period;
    const ws = r.words.filter((w) => w.start >= from - 0.3 && w.start < to - 0.3);
    const got = ws.map((w) => norm(w.text)).join(' ');
    if (got !== want) {
      failed = true;
      console.log(`  repetition ${k + 1} (${from.toFixed(2)}-${to.toFixed(2)} s) heard: "${ws.map((w) => w.text).join(' ')}"`);
      console.log('    ' + ws.map((w) => `${w.text}@${w.start.toFixed(2)}-${w.end.toFixed(2)}`).join(' '));
    }
    if (ws.length && norm(ws[0].text) === 'ask') worst = Math.max(worst, Math.abs(ws[0].start - (from + ref.en.first)));
  }
  console.log(`  repetitions start within ${(worst * 1000).toFixed(0)} ms of where they are`);
  if (worst > 0.05) fail('a piece landed at the wrong time');
}
if (failed) fail('words were lost or changed in the long timeline (above)');
const left = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('captionist-parakeet-') && !tmpBefore.has(n));
if (left.length) fail('temporary pieces were left behind: ' + left.join(', '));
console.log('engine smoke test passed');
