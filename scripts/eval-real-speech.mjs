/*
 * Measures Captionist on real speech: the TIMIT sample that ships with NLTK's
 * data (16 speakers from 8 US dialect regions, 160 read sentences, every word's
 * start and end hand-labelled - CC BY-NC-SA, so it is downloaded for the test,
 * never bundled). The recordings are joined into one 8-minute timeline, each
 * keeping its own room tone, and run through the panel's own pipeline with the
 * real engine: speech map, Parakeet in pieces, the rescue pass, pinning.
 *
 *   node scripts/eval-real-speech.mjs ENGINE_DIR TIMIT_DIR [--noisy] [--check]
 *
 * --noisy adds fan rumble, hum and hiss 10 dB below the voice. The audio goes
 * to the engine untouched, as in the panel. --check fails
 * the run if accuracy falls below the floor measured when this was written.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import vm from 'node:vm'; import { createRequire } from 'node:module';
const REPO = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const [ENGINE, T] = process.argv.slice(2).filter((a) => !a.startsWith('--')).map((p) => path.resolve(p));
const mode = process.argv.includes('--noisy') ? 'noisy' : 'clean';
const s = { Math, Number, String, Array, Object, JSON, Date, RegExp, Promise, Error, Float32Array, Float64Array, Uint8Array, Uint16Array, Int16Array, DataView, ArrayBuffer, Buffer, isFinite, isNaN, parseFloat, parseInt, decodeURIComponent, console, setTimeout, clearTimeout, navigator: {}, localStorage: { getItem: () => null }, process, require: createRequire(import.meta.url) };
s.window = s; vm.createContext(s);
for (const f of ['env', 'speech', 'timeline-audio', 'align', 'parakeet']) vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/js', f + '.js'), 'utf8'), s);
const { Speech, Align, Parakeet } = s;
const rate = 16000;
function wav(p) { const b = fs.readFileSync(p); let o = 12, d; while (o + 8 <= b.length) { const id = b.toString('ascii', o, o + 4), n = b.readUInt32LE(o + 4); if (id === 'data') d = b.subarray(o + 8, o + 8 + n); o += 8 + n + (n & 1); }
  const a = new Float32Array(d.length / 2); for (let i = 0; i < a.length; i++) a[i] = d.readInt16LE(i * 2) / 32768; return a; }
const files = fs.readdirSync(T).filter((d) => d.startsWith('dr')).sort().flatMap((d) => fs.readdirSync(path.join(T, d)).filter((f) => f.endsWith('.wav')).sort().map((f) => path.join(T, d, f)));
if (files.length < 100) { console.error('TIMIT sample not found under ' + T); process.exit(1); }
const parts = [], truth = []; let off = 0;
for (const f of files) {
  const a = wav(f); parts.push(a);
  for (const line of fs.readFileSync(f.replace('.wav', '.wrd'), 'utf8').trim().split('\n')) {
    const [b, e, w] = line.trim().split(/\s+/); truth.push([w, (off + Number(b)) / rate, (off + Number(e)) / rate]);
  }
  off += a.length;
}
const clean = new Float32Array(off); { let o = 0; for (const a of parts) { clean.set(a, o); o += a.length; } }
let audio = clean;
if (mode === 'noisy') {   // fan rumble + hum + hiss, 10 dB below the speech
  audio = new Float32Array(clean.length); let br = 0, rms = 0, nr = 0; const noise = new Float32Array(clean.length);
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  for (let i = 0; i < clean.length; i++) { br = 0.995 * br + 0.05 * rnd(); noise[i] = 0.6 * br + 0.3 * rnd() * 0.3 + 0.4 * Math.sin(2 * Math.PI * 60 * i / rate) * 0.3; nr += noise[i] ** 2; }
  for (let i = 0; i < clean.length; i++) if (Math.abs(clean[i]) > 0.02) rms += clean[i] ** 2;
  const k = Math.sqrt(rms / clean.length) / Math.sqrt(nr / clean.length) * 10 ** (-10 / 20) * 2;
  for (let i = 0; i < clean.length; i++) audio[i] = clean[i] + noise[i] * k;
}
const cleaned = audio;   // the panel sends the timeline as it is
const speech = Speech.map(cleaned, rate);
const t0 = Date.now();
const exe = path.join(ENGINE, 'bin', process.platform === 'win32' ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline');
const res = await Parakeet.transcribe({ binary: exe, modelDir: Parakeet.findModel(ENGINE), samples: cleaned, rate, speech, threads: Math.max(1, os.cpus().length - 1) });
const raw = res.words, pinned = Align.snap(raw, speech);
const norm = (w) => w.toLowerCase().replace(/[^a-z0-9']/g, '');
const ref = truth.map((t) => norm(t[0])), hyp = raw.map((w) => norm(w.text));
// word alignment (edit distance with backtrace)
const n = ref.length, m = hyp.length, D = Array.from({ length: n + 1 }, (_, i) => { const r = new Int32Array(m + 1); r[0] = i; return r; });
for (let j = 0; j <= m; j++) D[0][j] = j;
for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j] + 1, D[i][j - 1] + 1, D[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
const pairs = []; { let i = n, j = m; while (i > 0 && j > 0) { if (ref[i - 1] === hyp[j - 1] && D[i][j] === D[i - 1][j - 1]) { pairs.push([i - 1, j - 1]); i--; j--; } else if (D[i][j] === D[i - 1][j - 1] + 1) { i--; j--; } else if (D[i][j] === D[i - 1][j] + 1) i--; else j--; } }
console.log(`\n[${mode}] ${files.length} real recordings, ${(off / rate / 60).toFixed(1)} min · ${res.pieces} pieces · ${res.rescued} re-read · ${((Date.now() - t0) / 1000).toFixed(0)} s to transcribe`);
console.log(`rescue pass recovered ${res.rescuedWords} word(s)`);
console.log(`word error rate ${(D[n][m] / n * 100).toFixed(1)}% (${D[n][m]} errors in ${n} words)`);
const metrics = {};
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];
for (const [label, ws] of [['Parakeet alone', raw], ['pinned', pinned]]) {
  for (const edges of [false, true]) {
    const st = [], en = [];
    for (const [i, j] of pairs) {
      const [, ts, te] = truth[i];
      const pre = i ? ts - truth[i - 1][2] : 9, post = i + 1 < n ? truth[i + 1][1] - te : 9;
      // A caption edge is a word with at least 0.1 s of pause on that side.
      if (!edges || pre >= 0.1) st.push(Math.abs(ws[j].start - ts));
      if (!edges || post >= 0.1) en.push(Math.abs(ws[j].end - te));
    }
    if (label === 'pinned' && edges) { metrics.startsWithin2 = st.filter((x) => x <= 2 / 30).length / st.length; }
    const f = (a) => `median ${(q(a, 0.5) * 1000).toFixed(0).padStart(3)} ms · ≤1 frame ${(a.filter((x) => x <= 1 / 30).length / a.length * 100).toFixed(0).padStart(3)}% · ≤2 ${(a.filter((x) => x <= 2 / 30).length / a.length * 100).toFixed(0).padStart(3)}% · 90% within ${(q(a, 0.9) * 1000).toFixed(0)} ms`;
    console.log(`  ${(label + (edges ? ', caption edges' : ', every word')).padEnd(30)} starts ${f(st)}  (${st.length})`);
    console.log(`  ${''.padEnd(30)} ends   ${f(en)}  (${en.length})`);
  }
}
const wer = D[n][m] / n;
// Floors: what was measured when this was written (clean 4.7% / 93%, noisy
// 8.1% / 91%), with room for run-to-run variation.
const floor = mode === 'clean' ? { wer: 0.07, starts: 0.88 } : { wer: 0.11, starts: 0.84 };
if (process.argv.includes('--check')) {
  if (wer > floor.wer) { console.error(`FAIL word error rate ${(wer * 100).toFixed(1)}% is above ${(floor.wer * 100).toFixed(0)}%`); process.exit(1); }
  if (metrics.startsWithin2 < floor.starts) { console.error(`FAIL only ${(metrics.startsWithin2 * 100).toFixed(0)}% of caption starts within 2 frames (floor ${(floor.starts * 100).toFixed(0)}%)`); process.exit(1); }
  console.log('real-speech check passed');
}
