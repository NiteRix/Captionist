/*
 * Runs NVIDIA's Parakeet TDT 0.6B v3 through sherpa-onnx, both of which ship
 * inside the installer, and turns its output into timed words.
 *
 * Why Parakeet rather than Whisper: Whisper writes text and guesses at time
 * afterwards, so its word times drift - most visibly at the start of a
 * caption. Parakeet is a transducer: it decides *when* each piece of a word
 * happens as part of recognising it, so the timing is native rather than
 * reconstructed. It also punctuates and capitalises, and it does not invent
 * sentences over silence the way Whisper can.
 *
 * The timeline is cut into pieces of 8-25 s - always in the middle of a
 * pause, never through a word - and the pieces go to the tool a few minutes
 * at a time so the progress bar moves and the tool never has to hold a long
 * video at once. Afterwards, any stretch where the audio clearly has speech
 * but no word came back is decoded again on its own, so a sentence the
 * engine skipped does not become a hole in the captions.
 */
(function (global) {
  'use strict';

  var MODEL_FOLDER = 'parakeet-tdt-0.6b-v3';
  var FILES = {
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.int8.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt'
  };

  /*
   * The model is fetched at install time rather than shipped inside the
   * installer, so every file is pinned by size and SHA-256. The same values
   * are in installer/windows/captionist-setup.iss and scripts/fetch-engine.sh;
   * the tests fail if they ever disagree.
   */
  var MODEL = [
    { name: 'encoder.int8.onnx', size: 652282294, sha256: '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479' },
    { name: 'decoder.int8.onnx', size: 11845274, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5' },
    { name: 'joiner.int8.onnx', size: 6355277, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98' },
    { name: 'tokens.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' }
  ];
  var MODEL_BYTES = 670576784;

  // Tried in order. The first is a copy published with Captionist's own
  // releases; the second is the sherpa-onnx project's.
  var SOURCES = [
    'https://github.com/NiteRix/Captionist/releases/download/model-parakeet-tdt-0.6b-v3/',
    'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/main/'
  ];

  // The 25 languages Parakeet v3 was trained on. It detects which by itself.
  var LANGUAGES = ['bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it',
                   'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk'];

  /*
   * Pieces of 8-25 s. Longer pieces decode a little faster, but on Windows
   * the engine was seen, now and then, to return nothing for a whole sentence
   * in the middle of a 45 s piece. 25 s is about the length the model was
   * trained on, and the rescue pass below catches anything that still slips.
   */
  var PLAN = { minLen: 8, maxLen: 25, groupSeconds: 180, minSpeechHops: 5,
               minMissed: 0.5, rescuePad: 0.3, maxRescue: 60, silencePad: 0.25,
               minGap: 2.0, gapLoud: 0.5 };

  /*
   * Every piece goes to the engine with a quarter second of true silence
   * before and after it. A piece that starts abruptly inside noise - and in a
   * noisy clip even the pauses are noise - can make the model return nothing:
   * a 5 s piece under background voices came back empty bare and
   * word-perfect padded. Measured on 8 minutes of real speech, 0.25 s beat
   * both none and 0.5 s: 4.7% word errors clean against 6.0% and 6.3%.
   */
  function padded(samples, a, b, rate, pad) {
    var p = Math.round(pad * rate), n = b - a, out = new Float32Array(n + 2 * p);
    out.set(samples.subarray(a, b), p);
    var fade = Math.min(Math.round(0.01 * rate), n >> 1);     // no click at the joins
    for (var i = 0; i < fade; i++) {
      var g = i / fade;
      out[p + i] *= g;
      out[p + n - 1 - i] *= g;
    }
    return out;
  }

  function supports(language) {
    return !language || language === 'auto' || LANGUAGES.indexOf(language) >= 0;
  }

  function modelDir(extensionRoot) {
    var path = global.Env.node().path;
    return path.join(extensionRoot, 'models', MODEL_FOLDER);
  }

  /**
   * The model folder if every file is there at its full size, otherwise
   * null. Size rather than hash: hashing 650 MB every time the panel opens
   * would cost seconds, and every way a file gets here checks the hash.
   */
  function findModel(extensionRoot) {
    if (!extensionRoot) { return null; }
    var Env = global.Env, path = Env.node().path, dir = modelDir(extensionRoot);
    for (var i = 0; i < MODEL.length; i++) {
      if (Env.fileSize(path.join(dir, MODEL[i].name)) !== MODEL[i].size) { return null; }
    }
    return dir;
  }

  /* ------------------------------------------------------------ download */

  var activeRequests = [];

  function abortDownloads() {
    activeRequests.forEach(function (r) { try { r.destroy(new Error('Cancelled.')); } catch (e) {} });
    activeRequests = [];
  }

  /**
   * One file into dest, resuming a partial .part, checked against its hash.
   * onBytes(n) is called with every chunk that arrives.
   */
  function fetchFile(url, dest, file, onBytes) {
    var Env = global.Env, node = Env.node();
    var part = dest + '.part';

    return new Promise(function (resolve, reject) {
      var have = Math.max(0, Env.fileSize(part));
      if (have > file.size) { Env.remove(part); have = 0; }
      if (have && onBytes) { onBytes(have); }

      function request(u, redirects) {
        if (redirects > 8) { reject(new Error('Too many redirects.')); return; }
        var lib = /^http:/.test(u) ? node.http : node.https;
        var headers = { 'User-Agent': 'Captionist' };
        if (have > 0 && have < file.size) { headers.Range = 'bytes=' + have + '-'; }

        var req = lib.get(u, { headers: headers }, function (res) {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            var next = res.headers.location;
            if (!/^https?:/.test(next)) { next = u.replace(/^(https?:\/\/[^\/]+).*$/, '$1') + next; }
            request(next, redirects + 1);
            return;
          }
          if (res.statusCode === 416 || (have === file.size && res.statusCode !== 200)) {
            res.resume(); check(); return;
          }
          if (res.statusCode !== 200 && res.statusCode !== 206) {
            res.resume();
            reject(new Error('HTTP ' + res.statusCode));
            return;
          }
          if (res.statusCode === 200 && have) {        // the server ignored the range
            if (onBytes) { onBytes(-have); }
            have = 0;
          }
          var out = node.fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
          res.on('data', function (chunk) { if (onBytes) { onBytes(chunk.length); } });
          res.on('error', function (e) { out.close(); reject(e); });
          out.on('error', reject);
          res.pipe(out);
          out.on('finish', function () { out.close(check); });
        });
        req.on('error', function (e) { reject(e); });
        req.setTimeout(60000, function () { req.destroy(new Error('the server stopped responding')); });
        activeRequests.push(req);
      }

      function check() {
        var hash = node.crypto.createHash('sha256');
        var rs = node.fs.createReadStream(part);
        rs.on('data', function (d) { hash.update(d); });
        rs.on('error', reject);
        rs.on('end', function () {
          if (hash.digest('hex') !== file.sha256) {
            Env.remove(part);
            reject(new Error(file.name + ' did not match its checksum'));
            return;
          }
          try {
            Env.remove(dest);
            node.fs.renameSync(part, dest);
          } catch (e) { reject(e); return; }
          resolve();
        });
      }

      request(url, 0);
    });
  }

  /**
   * Fetches whatever part of the model is missing into the extension's own
   * models folder. For when the installer could not: no network at install
   * time, or a copy installed from the portable zip.
   *
   * onProgress(fraction, receivedBytes, totalBytes)
   */
  function downloadModel(extensionRoot, onProgress, sources) {
    var Env = global.Env;
    Env.requireNode();
    var node = Env.node();
    var dir = modelDir(extensionRoot);
    Env.ensureDir(node.path.join(extensionRoot, 'models'));
    Env.ensureDir(dir);
    sources = sources || SOURCES;

    var need = MODEL.filter(function (f) {
      return Env.fileSize(node.path.join(dir, f.name)) !== f.size;
    });
    var total = 0, done = 0;
    MODEL.forEach(function (f) { total += f.size; });
    MODEL.forEach(function (f) { if (need.indexOf(f) < 0) { done += f.size; } });
    function bytes(n) {
      done += n;
      if (onProgress) { onProgress(Math.max(0, Math.min(1, done / total)), done, total); }
    }

    var chain = Promise.resolve();
    need.forEach(function (f) {
      chain = chain.then(function () {
        var dest = node.path.join(dir, f.name), errors = [], start = done;
        var attempt = Promise.reject(null);
        sources.forEach(function (base) {
          attempt = attempt.catch(function (err) {
            if (err) { errors.push(err.message || String(err)); }
            if (/cancel/i.test(err && err.message)) { throw err; }
            done = start;                              // a failed source's bytes do not count
            return fetchFile(base + f.name, dest, f, bytes);
          });
        });
        return attempt.catch(function (err) {
          if (/cancel/i.test(err && err.message)) { throw err; }
          errors.push(err.message || String(err));
          throw new Error('Could not download ' + f.name + ' (' + errors.join('; ') + ').');
        });
      });
    });
    return chain.then(function () {
      if (!findModel(extensionRoot)) { throw new Error('The speech model is still incomplete after downloading.'); }
      return dir;
    });
  }

  /**
   * Where to cut the timeline: [{ start, end }] in seconds, covering all of
   * it, minus pieces with no speech at all.
   *
   * speech - Speech.map() of the same audio, or null for plain fixed cuts
   */
  function plan(duration, speech, settings) {
    var o = {}, k;
    for (k in PLAN) { if (PLAN.hasOwnProperty(k)) { o[k] = PLAN[k]; } }
    if (settings) { for (k in settings) { if (settings.hasOwnProperty(k)) { o[k] = settings[k]; } } }

    var db = speech && speech.db, hop = speech ? speech.hop : 0.01, thr = speech ? speech.threshold : 0;
    var spans = [], cursor = 0;

    while (duration - cursor > o.maxLen) {
      var cut = cursor + o.maxLen;
      if (db && db.length) {
        var a = Math.floor((cursor + o.minLen) / hop), b = Math.min(db.length - 1, Math.floor((cursor + o.maxLen) / hop));
        var bestLen = 0, bestMid = -1, runStart = -1, h, low = a;
        for (h = a; h <= b + 1; h++) {
          var quiet = h <= b && db[h] < thr;
          if (quiet && runStart < 0) { runStart = h; }
          if (!quiet && runStart >= 0) {
            // ">=" prefers the later of two equal pauses: longer pieces, fewer cuts.
            if (h - runStart >= bestLen) { bestLen = h - runStart; bestMid = Math.floor((runStart + h) / 2); }
            runStart = -1;
          }
          if (h <= b && db[h] < db[low]) { low = h; }
        }
        cut = (bestMid >= 0 ? bestMid : low) * hop;
      }
      spans.push({ start: cursor, end: cut });
      cursor = cut;
    }
    if (duration > cursor) { spans.push({ start: cursor, end: duration }); }

    if (!db || !db.length) { return spans; }
    return spans.filter(function (s) {
      var loud = 0, h, last = Math.min(db.length, Math.ceil(s.end / hop));
      for (h = Math.floor(s.start / hop); h < last; h++) { if (db[h] >= thr) { loud++; } }
      return loud >= o.minSpeechHops;
    });
  }

  /** Pieces in batches of about `seconds` of audio each. */
  function group(spans, seconds) {
    var out = [], cur = [], total = 0;
    spans.forEach(function (s) {
      var len = s.end - s.start;
      if (cur.length && total + len > seconds) { out.push(cur); cur = []; total = 0; }
      cur.push(s); total += len;
    });
    if (cur.length) { out.push(cur); }
    return out;
  }

  /**
   * sherpa-onnx-offline writes one JSON object per input file to stdout, in
   * the order the files were given; everything else goes to stderr.
   */
  function parseOutput(lines) {
    var out = [];
    lines.forEach(function (line) {
      line = String(line).trim();
      if (line.charAt(0) !== '{') { return; }
      try { out.push(JSON.parse(line)); } catch (e) { /* not a result line */ }
    });
    return out;
  }

  /**
   * sherpa-onnx opens files with narrow-character calls, which on Windows
   * cannot reach a path with non-ASCII letters in it (a user folder named
   * "Zoë", say). The 8.3 short form of the same path is plain ASCII.
   */
  function safePath(p) {
    if (!/[^\x00-\x7f]/.test(p)) { return p; }
    var Env = global.Env;
    if (!Env.isWindows) { return p; }
    try {
      var out = Env.node().cp.execSync('for %I in ("' + p + '") do @echo %~sI',
        { shell: 'cmd.exe', encoding: 'utf8', windowsHide: true, timeout: 8000 });
      var s = String(out).trim().split(/\r?\n/).pop();
      return s && !/[^\x00-\x7f]/.test(s) ? s : p;
    } catch (e) { return p; }
  }

  function threadCount() {
    var n = 4;
    try { n = global.Env.node().os.cpus().length; } catch (e) {}
    // Leave a couple of cores for Premiere, which is usually still in use.
    return Math.max(1, Math.min(16, n - 2));
  }

  /**
   * Stretches of clear speech - at least minMissed seconds of it, short dips
   * bridged - that no word overlaps. Each comes back padded a little either
   * side, ready to decode again. A stretch longer than maxRescue is left
   * alone: that long without a single word is music, not a skipped sentence.
   */
  function missedSpeech(words, speech, duration, settings) {
    var o = {}, k;
    for (k in PLAN) { if (PLAN.hasOwnProperty(k)) { o[k] = PLAN[k]; } }
    if (settings) { for (k in settings) { if (settings.hasOwnProperty(k)) { o[k] = settings[k]; } } }
    if (!speech || !speech.db || !speech.db.length) { return []; }

    var db = speech.db, hop = speech.hop, thr = speech.threshold, n = db.length;
    var bridge = Math.round(0.3 / hop), runs = [], start = -1, last = -1, h;
    for (h = 0; h <= n; h++) {
      var loud = h < n && db[h] >= thr;
      if (loud) { if (start < 0) { start = h; } last = h; }
      else if (start >= 0 && (h === n || h - last > bridge)) {
        runs.push([start * hop, (last + 1) * hop]);
        start = -1;
      }
    }
    var spans = runs.filter(function (r) {
      var len = r[1] - r[0];
      if (len < o.minMissed || len > o.maxRescue) { return false; }
      for (var i = 0; i < words.length; i++) {
        if (words[i].end > r[0] && words[i].start < r[1]) { return false; }
      }
      return true;
    }).map(function (r) {
      return { start: Math.max(0, r[0] - o.rescuePad), end: Math.min(duration, r[1] + o.rescuePad),
               speechStart: r[0], speechEnd: r[1] };
    });

    /*
     * With people talking in the background there is no quiet to tell where
     * a sentence went missing, so the stretch above never ends. Then the
     * sign is a long gap between words that is mostly sound: re-read it too,
     * in pieces no longer than the engine's usual ones.
     */
    function loudShare(a, b) {
      var from = Math.max(0, Math.floor(a / hop)), to = Math.min(n, Math.ceil(b / hop)), c = 0;
      for (var x = from; x < to; x++) { if (db[x] >= thr) { c++; } }
      return to > from ? c / (to - from) : 0;
    }
    var edges = [0];
    words.forEach(function (w) { edges.push(w.start, w.end); });
    edges.push(duration);
    for (var g = 0; g + 1 < edges.length; g += 2) {
      var a = edges[g] + 0.05, b = edges[g + 1] - 0.05;
      if (b - a < o.minGap || loudShare(a, b) < o.gapLoud) { continue; }
      var inside = 0;
      spans.forEach(function (sp) { inside += Math.max(0, Math.min(b, sp.speechEnd) - Math.max(a, sp.speechStart)); });
      if (inside > 0.5 * (b - a)) { continue; }               // already being re-read
      for (var c = a; c < b - 0.5; c += o.maxLen) {
        var e = Math.min(b, c + o.maxLen);
        spans.push({ start: c, end: e, speechStart: c, speechEnd: e });
      }
    }
    spans.sort(function (x, y) { return x.start - y.start; });
    return spans;
  }

  /**
   * opts = { binary, modelDir, samples (Float32Array), rate, speech,
   *          threads, isCancelled, plan }
   * onProgress(fraction, message)
   * resolves { words, language, pieces, rescued, rescuedWords }
   */
  function transcribe(opts, onProgress) {
    var Env = global.Env;
    Env.requireNode();
    var node = Env.node();
    var rate = opts.rate || 16000;
    var duration = opts.samples.length / rate;
    var groupSeconds = (opts.plan && opts.plan.groupSeconds) || PLAN.groupSeconds;
    var spans = plan(duration, opts.speech, opts.plan);
    var total = 0;
    spans.forEach(function (s) { total += s.end - s.start; });

    var dir = node.path.join(node.os.tmpdir(), 'captionist-parakeet-' + Date.now());
    Env.ensureDir(dir);
    // The tool runs from the pieces' folder, so every path it gets must be
    // absolute. A bare name (found on PATH) is left for the system to find.
    var model = node.path.resolve(opts.modelDir);
    var binary = /[\\\/]/.test(opts.binary) ? node.path.resolve(opts.binary) : opts.binary;
    var modelArgs = [
      '--encoder=' + safePath(node.path.join(model, FILES.encoder)),
      '--decoder=' + safePath(node.path.join(model, FILES.decoder)),
      '--joiner=' + safePath(node.path.join(model, FILES.joiner)),
      '--tokens=' + safePath(node.path.join(model, FILES.tokens)),
      '--model-type=nemo_transducer',
      '--decoding-method=greedy_search',
      '--num-threads=' + String(opts.threads || threadCount())
    ];
    var runs = 0;
    var pad = (opts.plan && opts.plan.silencePad !== undefined) ? opts.plan.silencePad : PLAN.silencePad;

    /** Decodes spans, a few minutes per run; onPiece(span, words) for each. */
    function decode(list, onPiece) {
      var chain = Promise.resolve();
      group(list, groupSeconds).forEach(function (batch) {
        chain = chain.then(function () {
          if (opts.isCancelled && opts.isCancelled()) { throw new Error('Cancelled.'); }
          var run = runs++;
          // Relative names, run from the folder holding them: always ASCII.
          var names = batch.map(function (s, i) {
            var name = 'p' + run + '_' + i + '.wav';
            var a = Math.floor(s.start * rate), b = Math.min(opts.samples.length, Math.ceil(s.end * rate));
            global.TimelineAudio.writeWav(node.path.join(dir, name), padded(opts.samples, a, b, rate, pad), rate);
            return name;
          });
          var lines = [];
          return Env.run(binary, modelArgs.concat(names), {
            cwd: dir,
            // A batch prints nothing until it is done; give a slow CPU room.
            stallSeconds: 1200,
            onLine: function (line, stream) { if (stream === 'stdout') { lines.push(line); } }
          }).then(function () {
            names.forEach(function (n) { Env.remove(node.path.join(dir, n)); });
            var results = parseOutput(lines);
            if (results.length !== batch.length) {
              throw new Error('The speech engine answered for ' + results.length + ' of ' +
                              batch.length + ' pieces. See Details for its output.');
            }
            results.forEach(function (r, i) {
              // Times come back measured from the start of the padding, and
              // the model may put the edge of a word in the padding itself:
              // keep every word inside the audio the piece really covers.
              var a = Math.floor(batch[i].start * rate) / rate;
              var lo = batch[i].start, hi = batch[i].end;
              var ws = global.Align.words(r, a - pad);
              ws.forEach(function (w) {
                w.heardStart = w.start;               // as the engine placed it, for de-duplicating
                w.heardEnd = w.end;
                if (w.start < lo) { w.start = lo; }
                if (w.end > hi) { w.end = hi; }
                if (w.end < w.start + 0.02) { w.end = Math.min(hi, w.start + 0.02); }
                if (w.end <= w.start) { w.start = Math.max(lo, w.end - 0.02); }
              });
              onPiece(batch[i], ws);
            });
          }, function (err) {
            names.forEach(function (n) { Env.remove(node.path.join(dir, n)); });
            throw err;
          });
        });
      });
      return chain;
    }

    var words = [], done = 0, rescued = [], rescuedWords = 0;
    if (onProgress) { onProgress(0, 'Transcribing  0%'); }

    return decode(spans, function (span, ws) {
      words = words.concat(ws);
      done += span.end - span.start;
      if (onProgress) {
        var f = total ? done / total : 1;
        onProgress(f, 'Transcribing  ' + Math.round(f * 100) + '%');
      }
    }).then(function () {
      rescued = missedSpeech(words, opts.speech, duration, opts.plan);
      if (!rescued.length) { return null; }
      if (onProgress) { onProgress(1, 'Rechecking ' + rescued.length + ' stretch(es) with no words'); }
      return decode(rescued, function (span, ws) {
        // Keep what lands in the speech that was missed, nothing that would
        // overlap a word already there.
        ws.forEach(function (w) {
          // Judged where the engine heard it, before it was kept inside the
          // piece: a neighbour's edge reaching into the stretch is not new.
          var hs = w.heardStart !== undefined ? w.heardStart : w.start;
          var he = w.heardEnd !== undefined ? w.heardEnd : w.end;
          var mid = (hs + he) / 2;
          if (mid < span.speechStart - 0.15 || mid > span.speechEnd + 0.15) { return; }
          for (var i = 0; i < words.length; i++) {
            if (words[i].end > hs && words[i].start < he) { return; }
          }
          words.push(w);
          rescuedWords++;
        });
      });
    }).then(function () {
      try { node.fs.rmdirSync(dir); } catch (e) {}
      words.sort(function (a, b) { return a.start - b.start; });
      return { words: words, language: '', pieces: spans.length,
               rescued: rescued.length, rescuedWords: rescuedWords };
    }, function (err) {
      try { node.fs.rmdirSync(dir); } catch (e) {}
      throw err;
    });
  }

  global.Parakeet = {
    transcribe: transcribe,
    plan: plan,
    group: group,
    missedSpeech: missedSpeech,
    PLAN: PLAN,
    parseOutput: parseOutput,
    supports: supports,
    findModel: findModel,
    modelDir: modelDir,
    LANGUAGES: LANGUAGES,
    FILES: FILES,
    MODEL: MODEL,
    MODEL_BYTES: MODEL_BYTES,
    SOURCES: SOURCES,
    downloadModel: downloadModel,
    abortDownloads: abortDownloads,
    MODEL_FOLDER: MODEL_FOLDER
  };
}(window));
