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
 * The model reads at most a few minutes comfortably, so the timeline is cut
 * into pieces of 15-45 s - always in the middle of a pause, never through a
 * word - and the pieces go to the tool a few minutes at a time so the
 * progress bar moves and the tool never has to hold a long video at once.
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

  // The 25 languages Parakeet v3 was trained on. It detects which by itself.
  var LANGUAGES = ['bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it',
                   'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk'];

  var PLAN = { minLen: 15, maxLen: 45, groupSeconds: 180, minSpeechHops: 5 };

  function supports(language) {
    return !language || language === 'auto' || LANGUAGES.indexOf(language) >= 0;
  }

  function modelDir(extensionRoot) {
    var path = global.Env.node().path;
    return path.join(extensionRoot, 'models', MODEL_FOLDER);
  }

  /** The model folder if every file is there, otherwise null. */
  function findModel(extensionRoot) {
    if (!extensionRoot) { return null; }
    var Env = global.Env, path = Env.node().path, dir = modelDir(extensionRoot);
    for (var k in FILES) {
      if (FILES.hasOwnProperty(k) && Env.fileSize(path.join(dir, FILES[k])) <= 0) { return null; }
    }
    return dir;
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
    return global.Whisper ? global.Whisper.threadCount() : 4;
  }

  /**
   * opts = { binary, modelDir, samples (Float32Array), rate, speech,
   *          threads, isCancelled }
   * onProgress(fraction, message)
   * resolves { words, language, pieces }
   */
  function transcribe(opts, onProgress) {
    var Env = global.Env;
    Env.requireNode();
    var node = Env.node();
    var rate = opts.rate || 16000;
    var duration = opts.samples.length / rate;
    var spans = plan(duration, opts.speech, opts.plan);
    var batches = group(spans, (opts.plan && opts.plan.groupSeconds) || PLAN.groupSeconds);
    var total = 0;
    spans.forEach(function (s) { total += s.end - s.start; });

    var dir = node.path.join(node.os.tmpdir(), 'captionist-parakeet-' + Date.now());
    Env.ensureDir(dir);
    var model = opts.modelDir;
    var modelArgs = [
      '--encoder=' + safePath(node.path.join(model, FILES.encoder)),
      '--decoder=' + safePath(node.path.join(model, FILES.decoder)),
      '--joiner=' + safePath(node.path.join(model, FILES.joiner)),
      '--tokens=' + safePath(node.path.join(model, FILES.tokens)),
      '--model-type=nemo_transducer',
      '--decoding-method=greedy_search',
      '--num-threads=' + String(opts.threads || threadCount())
    ];

    var words = [], done = 0, chain = Promise.resolve();
    if (onProgress) { onProgress(0, 'Transcribing  0%'); }

    batches.forEach(function (batch, bi) {
      chain = chain.then(function () {
        if (opts.isCancelled && opts.isCancelled()) { throw new Error('Cancelled.'); }
        // Relative names, run from the folder holding them: always ASCII.
        var names = batch.map(function (s, i) {
          var name = 'p' + bi + '_' + i + '.wav';
          var a = Math.floor(s.start * rate), b = Math.min(opts.samples.length, Math.ceil(s.end * rate));
          global.TimelineAudio.writeWav(node.path.join(dir, name), opts.samples.subarray(a, b), rate);
          return name;
        });
        var lines = [];
        return Env.run(opts.binary, modelArgs.concat(names), {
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
            words = words.concat(global.Align.words(r, batch[i].start));
            done += batch[i].end - batch[i].start;
          });
          if (onProgress) {
            var f = total ? done / total : 1;
            onProgress(f, 'Transcribing  ' + Math.round(f * 100) + '%');
          }
        }, function (err) {
          names.forEach(function (n) { Env.remove(node.path.join(dir, n)); });
          throw err;
        });
      });
    });

    return chain.then(function () {
      try { node.fs.rmdirSync(dir); } catch (e) {}
      return { words: words, language: '', pieces: spans.length };
    }, function (err) {
      try { node.fs.rmdirSync(dir); } catch (e) {}
      throw err;
    });
  }

  global.Parakeet = {
    transcribe: transcribe,
    plan: plan,
    group: group,
    parseOutput: parseOutput,
    supports: supports,
    findModel: findModel,
    modelDir: modelDir,
    LANGUAGES: LANGUAGES,
    FILES: FILES,
    MODEL_FOLDER: MODEL_FOLDER
  };
}(window));
