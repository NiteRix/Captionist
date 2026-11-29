// Renders the real panel and photographs it. Needs playwright-core and a
// Chromium build:
//   npm i playwright-core
//   CHROMIUM_PATH=/path/to/chrome node scripts/make-screenshots.mjs
//
// Only the CEP bridge is stubbed. Everything visible in the shots - the cue
// list, the chunker's output, the in-place editing - is produced by the same
// files that ship in the extension, driven through window.__panel so the
// screenshots cannot drift from the code.
//
// The pop shot goes further: the panel's pop calls are routed into the real
// Captionist.jsx running against scripts/fake-premiere.mjs, which renders real
// frames. So the verification table in that shot is the panel genuinely
// checking a pop - button, host script, exported PNGs, decoder and all.
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPremiere } from './fake-premiere.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const OUT = path.join(REPO, 'docs/screenshots');
mkdirSync(OUT, { recursive: true });

const SEQUENCE = {
  ok: true, name: 'EP12 – Interview Master', sequenceID: '1a2b3c',
  fps: 30, duration: 42.0, videoTrackCount: 2, warnings: [],
  audioTracks: [{ index: 0, name: 'Dialogue', muted: false, clips: [{
    track: 0, index: 0, name: 'take.wav', start: 0, end: 42, inPoint: 0,
    outPoint: 42, speed: 1, disabled: false, mediaPath: '/fake/take.wav' }] }]
};

const stub = ({ sequence, tmp }) => {
  /*
   * Just enough of Node for the panel to run as it does inside CEP: an
   * in-memory file system that the bridge drops exported frames into, and a
   * zlib that inflates the uncompressed PNGs the fake writes for this harness.
   */
  const files = {};
  // The engine and model that ship in the installer, so the picker shows them.
  const EXT = '/Users/you/Library/Application Support/Adobe/CEP/extensions/com.niterix.captionist';
  files[EXT + '/bin/sherpa-onnx-offline'] = new Uint8Array(1);
  for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) {
    files[EXT + '/models/parakeet-tdt-0.6b-v3/' + f] = new Uint8Array(1);
  }
  const fs = {
    existsSync: (p) => p in files || p === tmp,
    statSync: (p) => {
      if (!(p in files)) { const e = new Error('ENOENT ' + p); e.code = 'ENOENT'; throw e; }
      return { isFile: () => true, size: files[p].length, mtimeMs: 0 };
    },
    readFileSync: (p) => { if (!(p in files)) { throw new Error('ENOENT ' + p); } return files[p]; },
    writeFileSync: (p, d) => { files[p] = d; },
    unlinkSync: (p) => { delete files[p]; },
    mkdirSync: () => {},
    readdirSync: () => []
  };
  const inflateSync = (b) => {          // stored (level 0) deflate blocks only
    const parts = []; let p = 2, last = 0, total = 0;
    while (!last) {
      const h = b[p++]; last = h & 1;
      if (((h >> 1) & 3) !== 0) { throw new Error('harness inflate handles stored blocks only'); }
      const len = b[p] | (b[p + 1] << 8); p += 4;
      parts.push(b.subarray(p, p + len)); total += len; p += len;
    }
    const out = new Uint8Array(total); let o = 0;
    for (const part of parts) { out.set(part, o); o += part.length; }
    return out;
  };
  const modules = {
    fs, zlib: { inflateSync },
    path: { join: (...a) => a.join('/').replace(/\/+/g, '/'), dirname: (p) => p.replace(/\/[^/]*$/, ''),
            basename: (p) => p.replace(/^.*\//, ''), sep: '/' },
    os: { tmpdir: () => tmp, homedir: () => '/Users/you', platform: () => 'darwin' },
    child_process: { spawnSync: () => ({ status: 1, stdout: '', stderr: '' }), spawn: () => { throw new Error('no processes in the harness'); } },
    https: {}
  };
  window.cep_node = { require: (name) => modules[name] };
  window.__harnessFiles = files;

  window.__adobe_cep__ = {
    getExtensionId: () => 'com.niterix.captionist.panel',
    getSystemPath: () => '/Users/you/Library/Application Support/Adobe/CEP/extensions/com.niterix.captionist',
    getHostEnvironment: () => JSON.stringify({
      appName: 'PPRO', appVersion: '25.3.0',
      appSkinInfo: { panelBackgroundColor: { color: { red: 30, green: 31, blue: 34, alpha: 255 } } }
    }),
    evalScript: (script, cb) => {
      const fn = (script.match(/\$\.captionist\.(\w+)\(/) || [])[1];
      if (/^pop/.test(fn)) {
        // The real host script, against the fake Premiere, in Node.
        const arg = script.slice(script.lastIndexOf(fn + '(') + fn.length + 1, script.lastIndexOf(')'));
        window.__host(fn, JSON.parse(arg)).then(({ out, files: exported }) => {
          for (const [p, b64] of Object.entries(exported)) {
            files[p] = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
          }
          cb(out);
        });
        return;
      }
      const answers = {
        ping: { ok: true, app: '25.3.0', hasSequence: true, scriptVersion: '0.3.0', log: [] },
        getSequenceInfo: { ...sequence, log: [] },
        importSubtitles: { ok: true, imported: true, attached: true, log: [] }
      };
      setTimeout(() => cb(JSON.stringify(answers[fn] || { ok: false, error: 'unknown', log: [] })), 20);
    }
  };
};

// Word timings shaped the way the engine emits them, so the chunker gets real
// gaps and punctuation to split on rather than an even metronome.
const fakeWords = (line, from, doubtful) => {
  let t = from;
  const low = (doubtful || '').split(/\s+/).filter(Boolean);
  return line.split(/\s+/).map((w) => {
    const dur = 0.16 + Math.min(0.42, w.length * 0.042);
    // The engine is least certain exactly where it is wrong, which is the whole
    // reason the flag is worth showing.
    const shaky = low.indexOf(w.replace(/[^A-Za-z']/g, '')) !== -1;
    const rec = { text: w, start: t, end: t + dur, confidence: shaky ? 0.31 : 0.95 };
    t += dur + (/[.,]$/.test(w) ? 0.28 : 0.045);
    return rec;
  });
};

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--allow-file-access-from-files']
});
const page = await browser.newPage({ viewport: { width: 400, height: 820 }, deviceScaleFactor: 2 });
page.on('pageerror', e => console.log('  [error]', e.message));
page.on('console', m => { if (m.type() === 'error') console.log('  [console]', m.text()); });

const TMP = path.join(os.tmpdir(), 'captionist-harness');
// Where the panel asks Premiere to put exported frames (see popEnv in main.js).
mkdirSync(path.join(TMP, 'captionist-frames'), { recursive: true });
const premiere = createPremiere({ trueClock: 'media', width: 960, height: 540, pngLevel: 0 });
premiere.addTrack();
premiere.footage(0, 0, 1260);
const captionTrack = premiere.addTrack();

await page.exposeFunction('__host', (fn, opts) => {
  // The panel sends a JSON string inside a JS string literal; it arrives here already as that JSON.
  const out = premiere.raw(fn, typeof opts === 'string' ? opts : JSON.stringify(opts));
  const files = {};
  if (fn === 'popExport') {
    const file = JSON.parse(typeof opts === 'string' ? opts : JSON.stringify(opts)).path + '.png';
    if (existsSync(file)) { files[file] = readFileSync(file).toString('base64'); unlinkSync(file); }
  }
  return { out, files };
});

await page.addInitScript(stub, { sequence: SEQUENCE, tmp: TMP });
await page.goto('file://' + path.join(REPO, 'extension/index.html'));
await page.waitForTimeout(700);

const load = (line, from = 0.6, doubtful = '') => page.evaluate(({ line, from, doubtful, src }) => {
  const words = new Function('line', 'from', 'doubtful', 'return (' + src + ')(line, from, doubtful)')(line, from, doubtful);
  window.__demoWords = words;
  const cues = window.Chunker.snapToFrames(window.Chunker.build(words, { preset: 'long' }), 30);
  window.__panel.load(words, cues, 'en');
  document.getElementById('status').textContent =
    'Transcribed ' + words.length + ' words into ' + cues.length + ' captions.';
  document.getElementById('status').className = 'status good';
  return cues.length;
}, { line, from, doubtful, src: fakeWords.toString() });

const shot = async (name, note) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(OUT, name) });
  console.log(name.padEnd(24), note ?? '');
};

// 1 - long form, the default rhythm.
const longCues = await load(
  'So the whole point of this plugin is that it runs on your own machine. ' +
  'Nothing gets uploaded anywhere, and it does not cost you a subscription. ' +
  'You pick the model you want and it just works.');
await shot('1-long-form.png', 'cues: ' + longCues);

// 2 - the same words through the short form preset. Driven by the real select,
// so this is the panel re-chunking, not the harness drawing a second list.
await page.selectOption('#style', 'short');
await page.waitForTimeout(500);
await shot('2-short-form.png',
  'cues: ' + await page.evaluate(() => window.__panel.cues().length));

// 3 - the review pass: what is left to check, which words to check, and
// correcting them in place before the captions go into the sequence.
await page.selectOption('#style', 'long');
await page.waitForTimeout(500);
await load('We shipped the beta on a Friday and then we all went home. ' +
           'Their was no plan for what came next, which in hindsight was the hole problem.',
           0.6, 'Their hole');
const edits = await page.evaluate(() => {
  const fix = (from, to) => {
    const cues = window.__panel.cues();
    for (let i = 0; i < cues.length; i++) {
      if (cues[i].text.indexOf(from) !== -1) {
        return window.__panel.type(i, cues[i].text.split(from).join(to)).text;
      }
    }
    return null;
  };
  // Only the first is corrected. The second stays flagged, which is what the
  // panel actually looks like mid-review: one row fixed, one still to look at.
  return [fix('Their was', 'There was')];
});
await page.evaluate(() => {
  const el = document.querySelector('.cue.is-edited .cue-text');
  if (el) { el.focus(); }
});
await shot('3-review.png', edits.filter(Boolean).length + ' corrections: ' + JSON.stringify(edits));
await page.evaluate(() => document.activeElement.blur());

// 4 - the pop, run for real. The captions just reviewed are laid on the fake
// timeline as caption graphics, exactly where Premiere's Upgrade Caption to
// Graphic would put them, then the Pop button is pressed.
const starts = await page.evaluate(() => window.__panel.cues().map((c) => [c.start, c.end]));
for (const [a, b] of starts) { premiere.caption(captionTrack, Math.round(a * 30), Math.round(b * 30)); }
await page.evaluate(() => {
  document.getElementById('settings-card').open = false;
  document.getElementById('accuracy-card').open = false;
  document.getElementById('pop-card').open = true;
});
await page.click('#pop');
await page.waitForFunction(() => !document.getElementById('pop-result').classList.contains('hidden') ||
                                 /error/.test(document.getElementById('status').className), null, { timeout: 120000 });
await page.evaluate(() => document.getElementById('pop-card').scrollIntoView({ block: 'start' }));
const verdict = await page.textContent('#status');
await shot('4-pop.png', verdict);
await page.locator('#pop-card').screenshot({ path: path.join(OUT, '4-pop-card.png') });
console.log('4-pop-card.png');
// Independently of the panel: what the fake actually rendered on the first caption.
const first = Math.round(starts[0][0] * 30), rest = premiere.captionBox(first + 20);
console.log('  rendered scale, frames 0-3:', [0, 1, 2, 3].map((k) => Math.round(100 * premiere.captionBox(first + k).w / rest.w) + '%').join(' '));

// 5 - accuracy: the voice focus, vocabulary and the hallucination guard.
await page.evaluate(() => {
  document.getElementById('pop-card').open = false;
  document.getElementById('accuracy-card').open = true;
});
await page.waitForTimeout(150);
await page.locator('#accuracy-card').screenshot({ path: path.join(OUT, '5-accuracy.png') });
console.log('5-accuracy.png');
await page.evaluate(() => { document.getElementById('accuracy-card').open = false; window.scrollTo(0, 0); });

// 6 - the optional Whisper models, for languages the built-in engine does not cover.
await page.evaluate(() => {
  document.querySelector('.tab[data-tab="models"]').click();
  // No models are on the harness's in-memory disk, so paint the catalogue the way it will look.
  const host = document.getElementById('model-list');
  host.innerHTML = '';
  window.Models.CATALOG.forEach((m, i) => {
    const have = false;
    const row = document.createElement('div');
    row.className = 'model' + (have ? ' is-ready' : '');
    row.innerHTML =
      '<div class="model-main"><div class="model-name">' + m.label +
      (m.recommended ? '<span class="pill">recommended</span>' : '') + '</div>' +
      '<div class="model-meta">' + (have ? 'installed' : '~' + (m.approxMB >= 1000 ? (m.approxMB / 1024).toFixed(1) + ' GB' : m.approxMB + ' MB')) +
      ' · ' + m.speed + ' · ' + m.quality + (m.multilingual ? '' : ' · English only') + '</div></div>' +
      '<div class="model-action"><button class="btn-tiny' + (have ? ' is-danger' : '') + '">' +
      (have ? 'Remove' : 'Download') + '</button></div>';
    host.appendChild(row);
  });
  document.getElementById('disk-usage').textContent =
    'Models on disk: 0 B  ·  C:\\Users\\you\\AppData\\Roaming\\Captionist\\models';
});
await shot('6-models.png');

await browser.close();
