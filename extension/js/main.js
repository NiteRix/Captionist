/*
 * Panel controller: transcribe the timeline with the built-in engine, shape
 * the captions, put them back.
 */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'captionist.settings.v1';
  var RANGES = ['maxWords', 'maxCharsPerLine', 'maxLines', 'maxDuration', 'gapSplit',
                'maxCps', 'leadOut', 'lowConfidence', 'popFrames'];
  var CHECKS = ['splitOnPunctuation', 'avoidWidows', 'skipMutedTracks', 'attach',
                'dropHallucinations', 'snapEdges', 'countRepeats'];

  var DEFAULTS = {
    style: 'long',
    prompt: '',
    binName: 'Captions',
    attach: true,
    skipMutedTracks: true,
    maxWords: 12,
    maxCharsPerLine: 42,
    maxLines: 2,
    maxDuration: 6,
    gapSplit: 0.4,
    maxCps: 17,
    leadOut: 0.16,
    lowConfidence: 0.6,
    dropHallucinations: true,
    snapEdges: true,
    countRepeats: true,
    splitOnPunctuation: true,
    avoidWidows: true,
    popFrames: 2.5
  };

  var settings = {};
  var sequenceInfo = null;
  var words = null;
  var cues = null;
  var originalCues = {};      // index -> pre-edit cue, for Revert
  var droppedCount = 0;       // hallucinated cues thrown away this run
  var replacedCount = 0;      // words rewritten by the vocabulary list
  var uncertainCursor = 0;    // where "next to check" has got to
  var detectedLanguage = '';
  var busy = false;
  var cancelRequested = false;
  var extensionRoot = '';
  var tools = { ffmpeg: null, sherpa: null, parakeetModel: null };
  var fetchingModel = false;
  var rechunkTimer = null;

  function $(id) { return document.getElementById(id); }

  /* ---------------------------------------------------------------- utils */

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) { sec = 0; }
    if (sec < 60) { return sec.toFixed(1) + 's'; }
    var m = Math.floor(sec / 60), s = Math.round(sec - m * 60);
    if (s === 60) { m += 1; s = 0; }
    if (m < 60) { return m + 'm ' + s + 's'; }
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }

  function fmtBytes(n) {
    if (!(n > 0)) { return '0 MB'; }
    if (n < 1048576) { return Math.round(n / 1024) + ' KB'; }
    if (n < 1073741824) { return Math.round(n / 1048576) + ' MB'; }
    return (n / 1073741824).toFixed(1) + ' GB';
  }

  function logLine(msg) {
    var el = $('log'), t = new Date();
    var stamp = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) +
                ':' + ('0' + t.getSeconds()).slice(-2);
    el.textContent += '[' + stamp + '] ' + msg + '\n';
    el.scrollTop = el.scrollHeight;
  }

  function status(msg, kind) {
    var el = $('status');
    el.textContent = msg || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
    if (msg) { logLine(msg); }
  }

  function setBusy(on) {
    busy = on;
    $('transcribe').disabled = on || !sequenceInfo || !tools.parakeetModel;
    $('get-model').disabled = on;
    $('import').disabled = on || !cues || !cues.length;
    $('save').disabled = on || !cues || !cues.length;
    $('refresh').disabled = on;
    // The pop works on graphics already in the sequence, so it does not need
    // a transcript in the panel - only something on the timeline.
    $('pop').disabled = on || !sequenceInfo;
    $('unpop').disabled = on || !sequenceInfo;
  }

  function progress(fraction, text) {
    $('progress').classList.remove('hidden');
    $('progress-bar').style.width = Math.round(Math.max(0, Math.min(1, fraction)) * 100) + '%';
    $('progress-text').textContent = text || '';
  }

  function hideProgress() { $('progress').classList.add('hidden'); }

  /* ------------------------------------------------------------- settings */

  function loadSettings() {
    settings = {};
    var stored = {};
    try { stored = JSON.parse(global.localStorage.getItem(STORAGE_KEY) || '{}'); } catch (e) {}
    Object.keys(DEFAULTS).forEach(function (k) {
      settings[k] = (stored && stored[k] !== undefined) ? stored[k] : DEFAULTS[k];
    });
  }

  function saveSettings() {
    try { global.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) {}
  }

  function readout(key, value) {
    if (key === 'gapSplit' || key === 'leadOut') { return Number(value).toFixed(2); }
    if (key === 'lowConfidence') { return Math.round(Number(value) * 100) + '%'; }
    if (key === 'popFrames') { return Number(value).toFixed(1); }
    if (key === 'maxCps') { return Number(value) > 0 ? String(Math.round(value)) : 'off'; }
    if (key === 'maxDuration') { return Number(value).toFixed(1); }
    return String(value);
  }

  function settingsToUi() {
    RANGES.forEach(function (k) {
      $(k).value = settings[k];
      $(k + '-out').textContent = readout(k, settings[k]);
    });
    CHECKS.forEach(function (k) { $(k).checked = !!settings[k]; });
    $('style').value = settings.style;
    $('prompt').value = settings.prompt;
    $('binName').value = settings.binName;
  }

  function uiToSettings() {
    RANGES.forEach(function (k) {
      settings[k] = Number($(k).value);
      $(k + '-out').textContent = readout(k, settings[k]);
    });
    CHECKS.forEach(function (k) { settings[k] = $(k).checked; });
    settings.style = $('style').value;
    settings.prompt = $('prompt').value.trim();
    settings.binName = $('binName').value.trim() || DEFAULTS.binName;
    saveSettings();
  }

  function applyPreset(name) {
    var p = global.Chunker.PRESETS[name];
    if (!p) { return; }
    RANGES.forEach(function (k) { if (p[k] !== undefined) { settings[k] = p[k]; } });
    ['splitOnPunctuation', 'avoidWidows'].forEach(function (k) {
      if (p[k] !== undefined) { settings[k] = p[k]; }
    });
    settingsToUi();
    saveSettings();
  }

  /* --------------------------------------------------------------- engine */

  /**
   * The installer fetches the speech model. If it could not - no network at
   * install time, or a copy set up from the portable zip - the panel offers
   * to fetch it once, into the extension's own folder.
   */
  function refreshEngine() {
    var hint = $('engine-hint'), btn = $('get-model');
    // Looked for again each time, so files put there by hand are picked up.
    if (extensionRoot && !fetchingModel) {
      try { tools.parakeetModel = global.Parakeet.findModel(extensionRoot); } catch (e) {}
    }
    if (!tools.sherpa) {
      hint.textContent = 'The speech engine is missing from this install. Reinstall Captionist from the latest Setup.exe.';
      btn.classList.add('hidden');
    } else if (!tools.parakeetModel) {
      hint.textContent = 'The speech model is not downloaded yet (' + fmtBytes(global.Parakeet.MODEL_BYTES) +
        ', once). The installer normally does this; it may have been offline.';
      btn.classList.remove('hidden');
    } else {
      hint.textContent = 'Times every word as it hears it and punctuates. Detects English and 24 other ' +
        'European languages by itself. Runs entirely on this computer.';
      btn.classList.add('hidden');
    }
    setBusy(busy);
  }

  function getModel() {
    if (busy || fetchingModel) { return; }
    fetchingModel = true;
    cancelRequested = false;
    setBusy(true);
    status('Downloading the speech model…');
    global.Parakeet.downloadModel(extensionRoot, function (f, got, total) {
      progress(f, 'Downloading the speech model  ' + Math.round(f * 100) + '%  ·  ' +
               fmtBytes(got) + ' of ' + fmtBytes(total));
    }).then(function (dir) {
      tools.parakeetModel = dir;
      hideProgress();
      status('Speech model downloaded and checked. Ready to transcribe.', 'good');
    }).catch(function (err) {
      hideProgress();
      if (cancelRequested) { status('Download stopped. It picks up where it left off next time.'); }
      else { status(err.message || String(err), 'error'); $('log-card').open = true; }
    }).then(function () {
      fetchingModel = false;
      cancelRequested = false;
      setBusy(false);
      refreshEngine();
    });
  }

  /* ------------------------------------------------------------- sequence */

  function invalidateResult() {
    words = null;
    cues = null;
    $('results').classList.add('hidden');
    $('empty-hint').classList.remove('hidden');
    $('import').disabled = true;
    $('save').disabled = true;
  }

  function refreshSequence(quiet) {
    return global.Host.getSequenceInfo().then(function (info) {
      sequenceInfo = info;
      $('sequence-name').textContent = info.name;
      $('sequence-name').title = info.name + ' — ' + fmtTime(info.duration) +
                                 ' @ ' + info.fps.toFixed(2) + ' fps';
      info.warnings.forEach(function (w) { logLine('Note: ' + w); });
      global.Host.drainLog().forEach(logLine);      // e.g. nested sequences opened up
      if (!quiet) {
        status('Ready. ' + fmtTime(info.duration) + ' of timeline, ' +
               info.audioTracks.length + ' audio track(s).');
      }
      setBusy(busy);
      return info;
    }).catch(function (err) {
      sequenceInfo = null;
      $('sequence-name').textContent = '—';
      invalidateResult();
      setBusy(busy);
      status(err.message, 'error');
    });
  }

  /* ---------------------------------------------------------- transcribe */

  function chunkSettings() {
    return {
      preset: settings.style,
      maxWords: settings.maxWords,
      maxCharsPerLine: settings.maxCharsPerLine,
      maxLines: settings.maxLines,
      maxDuration: settings.maxDuration,
      gapSplit: settings.gapSplit,
      maxCps: settings.maxCps,
      // One control, two numbers: a caption that arrives a touch early and
      // leaves a touch late reads as being in time. Coming in as late as it
      // goes out does not.
      leadOut: settings.leadOut,
      leadIn: settings.leadOut / 2,
      lowConfidence: settings.lowConfidence,
      splitOnPunctuation: settings.splitOnPunctuation,
      avoidWidows: settings.avoidWidows
    };
  }

  function rechunk() {
    if (!words || !words.length) { return; }
    if (!confirmDiscardEdits()) { settingsToUi(); return; }
    originalCues = {};
    // Repeats are counted at shaping time, so the switch takes effect at once
    // and the transcript underneath keeps every word as it was heard.
    var shaped = settings.countRepeats ? global.Align.countRepeats(words) : words;
    cues = global.Chunker.build(shaped, chunkSettings());
    if (sequenceInfo) { cues = global.Chunker.snapToFrames(cues, sequenceInfo.fps); }
    showResult();
  }

  function showResult() {
    var s = global.Chunker.stats(cues, { lowConfidence: settings.lowConfidence });
    $('results').classList.remove('hidden');
    $('empty-hint').classList.add('hidden');
    $('stat-cues').textContent = String(s.count);
    $('stat-words').textContent = String(words ? words.length : 0);
    $('stat-perCue').textContent = s.wordsPerCue.toFixed(1);
    $('detected').textContent =
      (detectedLanguage ? 'Detected ' + detectedLanguage.toUpperCase() + ' · ' : '') +
      'average ' + s.averageDuration.toFixed(2) + 's on screen · ' +
      Math.round(s.charsPerCue) + ' characters per caption';

    renderPreview();

    $('import').disabled = !cues.length;
    $('save').disabled = !cues.length;
  }

  /**
   * The cue list, editable in place.
   *
   * Corrections made here go into the caption track as typed, so a typo is
   * cheapest to fix before the captions are added. They are kept against the
   * cue and survive anything that does not re-derive cues from the transcript.
   */
  function renderPreview() {
    var list = $('preview');
    list.innerHTML = '';
    if (!cues) { updateEditBar(); $('quality').classList.add('hidden'); return; }

    var limit = Math.min(cues.length, 200);
    for (var i = 0; i < limit; i++) { list.appendChild(cueRow(cues[i], i)); }

    if (cues.length > limit) {
      var more = document.createElement('div');
      more.className = 'cue';
      more.innerHTML = '<span class="cue-time"></span><span class="cue-text">' +
                       (cues.length - limit) + ' more\u2026</span>';
      list.appendChild(more);
    }
    updateEditBar();
    updateQuality(global.Chunker.stats(cues, { lowConfidence: settings.lowConfidence }));
  }

  function cueField(index) {
    return $('preview').querySelector('.cue-text[data-index="' + index + '"]');
  }

  /**
   * What is left to look at, in one line.
   *
   * The point of the whole panel is that you should not have to read all 300
   * captions to trust them. This says how many are worth opening: the ones
   * with a doubtful word in them, and the ones still too fast to read.
   */
  function updateQuality(s) {
    var el = $('quality');
    if (!cues || !cues.length) { el.classList.add('hidden'); return; }

    var bits = [];
    if (s.uncertainCues) {
      bits.push('<button class="chip chip-warn" id="next-uncertain">' + s.uncertainCues +
                ' to check</button>');
    }
    if (s.fastCues) {
      bits.push('<span class="chip chip-fast" title="No room to hold these any longer">' +
                s.fastCues + ' still fast</span>');
    }
    if (droppedCount) {
      bits.push('<span class="chip" title="Listed in the log">' + droppedCount +
                ' dropped</span>');
    }
    if (replacedCount) {
      bits.push('<span class="chip" title="From your vocabulary list">' + replacedCount +
                ' corrected by vocabulary</span>');
    }
    if (!bits.length) {
      bits.push('<span class="chip chip-good">nothing flagged</span>');
    }
    bits.push('<span class="chip chip-quiet">' + s.averageCps.toFixed(0) + ' chars/sec</span>');

    el.innerHTML = bits.join('');
    el.classList.remove('hidden');

    var jump = $('next-uncertain');
    if (jump) { jump.addEventListener('click', focusNextUncertain); }
  }

  /** Walks the doubtful captions in order, so review is one button. */
  function focusNextUncertain() {
    if (!cues) { return; }
    var bar = settings.lowConfidence;
    var start = uncertainCursor;
    for (var n = 0; n < cues.length; n++) {
      var i = (start + n) % cues.length;
      if (typeof cues[i].confidence === 'number' && cues[i].confidence < bar) {
        uncertainCursor = i + 1;
        var el = cueField(i);
        if (el) {
          el.parentNode.scrollIntoView({ block: 'center' });
          el.focus();
        }
        return;
      }
    }
    status('No captions left below ' + Math.round(bar * 100) + '% confidence.');
  }

  /**
   * Fills a cue's editable span, one element per word, so the words the engine
   * was least sure of can be marked.
   *
   * layout() joins each line's words with single spaces, so the word count per
   * line is the line's space count plus one - which is how the flat word list
   * is mapped back onto the wrapped lines without storing it twice.
   */
  function paintWords(host, cue) {
    host.innerHTML = '';
    var words = cue.words || [];
    var lines = cue.lines || [cue.text];

    if (!words.length) { host.textContent = cue.text; return; }

    var at = 0;
    for (var l = 0; l < lines.length; l++) {
      if (l > 0) { host.appendChild(document.createElement('br')); }
      var count = lines[l] ? lines[l].split(' ').length : 0;
      for (var w = 0; w < count && at < words.length; w++, at++) {
        if (w > 0) { host.appendChild(document.createTextNode(' ')); }
        var word = words[at];
        var span = document.createElement('span');
        span.textContent = word.text;
        if (typeof word.confidence === 'number' && word.confidence < settings.lowConfidence) {
          span.className = 'w-low';
          span.title = 'The engine scored this ' + Math.round(word.confidence * 100) + '%';
        }
        host.appendChild(span);
      }
    }
    // Any word the line map did not account for still has to be visible.
    for (; at < words.length; at++) {
      host.appendChild(document.createTextNode((at ? ' ' : '') + words[at].text));
    }
  }

  /** Rebuilds one row in place, keeping the rest of the list untouched. */
  function refreshRow(index) {
    var el = cueField(index);
    if (!el || !cues || !cues[index]) { return; }
    var row = el.parentNode;
    row.parentNode.replaceChild(cueRow(cues[index], index), row);
  }

  function cueRow(cue, index) {
    var row = document.createElement('div');
    row.className = 'cue' + (cue.edited ? ' is-edited' : '') + (cue.fast ? ' is-fast' : '');

    var time = document.createElement('span');
    time.className = 'cue-time';
    time.textContent = global.Subtitles.stamp(cue.start, '.').slice(3, 11);
    time.title = 'On screen ' + cue.start.toFixed(2) + 's to ' + cue.end.toFixed(2) + 's' +
                 (typeof cue.cps === 'number' ? ' · ' + cue.cps.toFixed(0) + ' chars/sec' : '') +
                 (cue.fast ? ' — too fast to read, and no gap to borrow from' : '');

    var text = document.createElement('span');
    text.className = 'cue-text';
    text.contentEditable = 'true';
    text.spellcheck = true;
    text.setAttribute('data-index', String(index));
    paintWords(text, cue);

    text.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); text.blur(); }
      else if (e.key === 'Escape') { text.blur(); refreshRow(index); }
      else if (e.key === 'Tab') {
        // Tab straight to the next caption; correcting a transcript is a
        // keyboard job, not a mousing one.
        e.preventDefault();
        var nextIndex = index + (e.shiftKey ? -1 : 1);
        text.blur();
        var next = cueField(nextIndex);
        if (next) { next.focus(); }
      }
    });
    text.addEventListener('blur', function () { commitEdit(index, text); });

    row.appendChild(time);
    row.appendChild(text);
    return row;
  }

  function commitEdit(index, el) {
    if (!cues || !cues[index]) { return; }
    // contenteditable hands back non-breaking spaces and stray blank lines.
    var typed = el.innerText.replace(/\u00a0/g, ' ').replace(/\n{2,}/g, '\n').trim();
    var cue = cues[index];
    if (typed === cue.text) { return; }

    if (!typed) {
      el.textContent = cue.text;
      status('A caption cannot be empty.', 'error');
      return;
    }

    if (!originalCues[index]) { originalCues[index] = cue; }
    var updated = global.Chunker.editText(cue, typed, chunkSettings());
    cues[index] = updated;

    refreshRow(index);
    updateEditBar();
    updateQuality(global.Chunker.stats(cues, { lowConfidence: settings.lowConfidence }));
    logLine('Caption ' + (index + 1) + ' corrected to "' + updated.text.replace(/\n/g, ' ') + '"');
  }

  function editedCount() {
    if (!cues) { return 0; }
    var n = 0;
    for (var i = 0; i < cues.length; i++) { if (cues[i].edited) { n++; } }
    return n;
  }

  function updateEditBar() {
    var n = editedCount();
    $('edit-count').textContent = n ? n + ' caption' + (n === 1 ? '' : 's') + ' corrected' : '';
    $('revert-edits').classList.toggle('hidden', n === 0);
  }

  function revertEdits() {
    if (!cues) { return; }
    var restored = 0, i;
    for (i = 0; i < cues.length; i++) {
      if (originalCues[i]) { cues[i] = originalCues[i]; restored++; }
    }
    originalCues = {};
    if (restored) {
      renderPreview();
        status('Reverted ' + restored + ' correction(s).');
    }
  }

  /**
   * Find and replace over every caption at once.
   *
   * Corrections tend to be systematic - a name misheard the same way forty
   * times - and forty identical edits is not a review, it is data entry.
   * Each changed cue goes through the same editText path as a typed
   * correction, so timings behave identically.
   */
  function replaceAll() {
    if (!cues || !cues.length) { return; }
    var find = $('find').value;
    if (!find) { status('Type what to find first.'); return; }

    var result = global.Vocab.replaceInCues(cues, find, $('replace').value, chunkSettings());
    if (!result.changed.length) {
      status('No caption contains "' + find + '".');
      return;
    }

    for (var i = 0; i < result.changed.length; i++) {
      var at = result.changed[i];
      if (!originalCues[at]) { originalCues[at] = cues[at]; }
    }
    cues = result.cues;
    renderPreview();
    status('Replaced in ' + result.changed.length + ' caption' +
           (result.changed.length === 1 ? '' : 's') + '.', 'good');
    logLine('Replaced "' + find + '" with "' + $('replace').value + '" in ' +
            result.changed.length + ' caption(s).');
  }

  /**
   * Re-shaping rebuilds cues from the transcript and cannot carry manual
   * corrections across, so it asks rather than quietly discarding them.
   */
  function confirmDiscardEdits() {
    var n = editedCount();
    if (!n) { return true; }
    return global.confirm(
      'Re-shaping rebuilds the captions from the transcript, which discards your ' +
      n + ' correction' + (n === 1 ? '' : 's') + '.\n\nContinue?');
  }

  function transcribe() {
    if (busy) { return; }
    if (!tools.sherpa || !tools.parakeetModel) { refreshEngine(); status($('engine-hint').textContent, 'error'); return; }

    cancelRequested = false;
    setBusy(true);
    invalidateResult();
    status('Reading the timeline…');

    var wav = null;
    var speech = null;
    var vocab = global.Vocab.parse(settings.prompt);
    var isCancelled = function () { return cancelRequested; };
    droppedCount = 0;
    replacedCount = 0;
    uncertainCursor = 0;

    refreshSequence(true).then(function (info) {
      if (!info) { throw new Error('No sequence to transcribe.'); }
      return global.TimelineAudio.render(info, {
        ffmpeg: tools.ffmpeg,
        skipMutedTracks: settings.skipMutedTracks,
        tracks: 'all',
        keepSamples: true,
        isCancelled: isCancelled
      }, function (f, msg) { progress(f * 0.25, msg); });
    }).then(function (audio) {
      wav = audio.path;
      speech = audio.speech;
      audio.failures.forEach(function (f) {
        logLine('Could not decode ' + f.path.replace(/^.*[\\\/]/, '') + ': ' + f.error);
      });
      logLine('Audio ready: ' + fmtTime(audio.duration) + ' at ' + audio.rate + ' Hz.');
      if (speech) {
        logLine('Speech floor measured at ' + speech.threshold.toFixed(1) + ' dBFS.');
      }
      if (vocab.rules.length) {
        logLine('Vocabulary: ' + vocab.rules.length + ' rewrite rule(s).');
      }

      logLine('Engine: Parakeet TDT 0.6B v3.');
      var samples = audio.samples;
      audio.samples = null;
      return global.Parakeet.transcribe({
        binary: tools.sherpa,
        modelDir: tools.parakeetModel,
        samples: samples,
        rate: audio.rate,
        speech: speech,
        isCancelled: isCancelled
      }, function (f, msg) { progress(0.25 + f * 0.75, msg); }).then(function (r) {
        logLine('Read the speech in ' + r.pieces + ' piece(s), cut at pauses.');
        if (r.rescued) {
          logLine('Re-read ' + r.rescued + ' stretch(es) of speech that came back with no words; ' +
                  'recovered ' + r.rescuedWords + ' word(s).');
        }
        return r;
      });
    }).then(function (result) {
      if (wav) { global.Env.remove(wav); wav = null; }
      detectedLanguage = result.language || '';
      var heard = result.words.length;

      /*
       * Move each word edge that borders a pause onto the instant the voice
       * starts or stops. That is where a caption appears and disappears, so
       * it is the timing people notice.
       */
      if (settings.snapEdges && speech) {
        result.words = global.Align.snap(result.words, speech);
        var pinned = 0;
        result.words.forEach(function (w) { if (w.snappedStart) { pinned++; } if (w.snappedEnd) { pinned++; } });
        logLine('Pinned ' + pinned + ' word edge(s) next to pauses to where the voice starts or stops.');
      }

      /*
       * Clean the word stream before it is ever shaped into captions. Doing it
       * here rather than on the finished cues means a dropped hallucination
       * cannot leave a hole in the middle of a real sentence.
       */
      // No loop collapsing: that guarded against Whisper repeating itself,
      // and with Parakeet a repeat is something somebody actually said.
      var guarded = global.Guard.clean(result.words,
        settings.dropHallucinations ? speech : null, { loops: false });
      words = guarded.words;
      droppedCount = guarded.removed.length;
      guarded.removed.forEach(function (r) {
        logLine('Dropped ' + fmtTime(r.start) + '–' + fmtTime(r.end) + ' "' +
                r.text + '" — ' + r.reason);
      });

      var fixed = global.Vocab.apply(words, vocab);
      words = fixed.words;
      replacedCount = fixed.replacements.length;
      fixed.replacements.forEach(function (r) {
        logLine('Vocabulary: "' + r.from + '" → "' + r.to + '" at ' + fmtTime(r.start));
      });

      if (!words.length) {
        throw new Error(droppedCount
          ? 'Everything the engine returned looked like a hallucination over silence. ' +
            'Check the log, and turn the guard off in Accuracy if that is wrong.'
          : 'No speech was found in this timeline.');
      }

      rechunk();
      hideProgress();

      var note = 'Transcribed ' + heard + ' words into ' + cues.length + ' captions.';
      if (droppedCount) { note += ' Dropped ' + droppedCount + ' with no speech under them.'; }
      if (replacedCount) { note += ' Applied ' + replacedCount + ' vocabulary fix(es).'; }
      status(note, 'good');
    }).catch(function (err) {
      if (wav) { global.Env.remove(wav); }
      hideProgress();
      invalidateResult();
      if (cancelRequested || /cancel/i.test(err.message || '')) {
        status('Stopped. Nothing was changed.');
      } else {
        status(err.message || String(err), 'error');
        $('log-card').open = true;
      }
    }).then(function () {
      cancelRequested = false;
      setBusy(false);
    });
  }

  /* -------------------------------------------------------------- output */

  function writeSrtToTemp() {
    var node = global.Env.node();
    var safe = (sequenceInfo ? sequenceInfo.name : 'captions').replace(/[^\w.-]+/g, '_');
    var file = node.path.join(global.Env.dataDir(), safe + '.srt');
    global.Subtitles.write(file, global.Subtitles.toSrt(cues));
    return file;
  }

  function addToSequence() {
    if (!cues || !cues.length || busy) { return; }
    setBusy(true);
    status('Importing…');
    var file;
    try { file = writeSrtToTemp(); }
    catch (e) { setBusy(false); status('Could not write the subtitle file: ' + e.message, 'error'); return; }

    global.Host.importSubtitles({
      path: file,
      binName: settings.binName,
      attach: settings.attach
    }).then(function (res) {
      global.Host.drainLog().forEach(logLine);
      if (res.attached) {
        status('Captions imported and attached to the sequence.', 'good');
      } else {
        status('Captions imported into "' + settings.binName +
               '". Drag them onto the timeline — see Details for why they were not attached.', 'good');
      }
    }).catch(function (err) {
      global.Host.drainLog().forEach(logLine);
      status(err.message || String(err), 'error');
      $('log-card').open = true;
    }).then(function () { setBusy(false); });
  }

  /* ----------------------------------------------------------------- pop */

  function popEnv() {
    var node = global.Env.node();
    var dir = node.path.join(node.os.tmpdir(), 'captionist-frames');
    global.Env.ensureDir(dir);
    return {
      host: global.Host,
      readFrame: global.Pop.fileReader(node.fs, node.zlib),
      // Built here with Node's own separator: on Windows a path mixing / and
      // \\ is not something to hand to an undocumented export call.
      framePath: function (name) { return node.path.join(dir, name); },
      tempDir: dir,
      log: logLine,
      progress: progress
    };
  }

  function cueSpans() {
    if (!cues) { return []; }
    return cues.map(function (c) { return [c.start, c.end]; });
  }

  function showPopResult(report) {
    var el = $('pop-result');
    el.classList.remove('hidden');
    el.className = 'pop-result is-' + report.status;
    var html = '<div class="pop-verdict">' + report.message + '</div>';
    if (report.rows && report.rows.length) {
      html += '<table class="pop-table"><tr><th>Frame</th><th>Asked</th><th>Rendered</th></tr>';
      report.rows.forEach(function (r) {
        html += '<tr><td>' + r.frame + '</td><td>' + r.want.toFixed(0) + '%</td><td>' +
                r.got.toFixed(0) + '%</td></tr>';
      });
      html += '</table>';
    }
    el.innerHTML = html;
  }

  /**
   * Pops every caption graphic in over a couple of frames - but only after
   * trying it on one and reading back what Premiere actually rendered. See
   * pop.js for why that check is not optional.
   */
  function popCaptions() {
    if (busy) { return; }
    cancelRequested = false;
    setBusy(true);
    $('pop-result').classList.add('hidden');
    status('Checking the pop on one caption…');

    var env;
    try { env = popEnv(); }
    catch (e) { setBusy(false); status(e.message, 'error'); return; }

    global.Pop.run(env, { cues: cueSpans(), frames: settings.popFrames }).then(function (report) {
      hideProgress();
      global.Host.drainLog().forEach(logLine);
      showPopResult(report);
      status(report.message, report.status === 'verified' ? 'good' : (report.status === 'failed' ? 'error' : 'warn'));
      logLine('Pop: ' + report.status + (report.clock ? ' on the ' + report.clock + ' clock' : '') + '.');
      if (report.status !== 'verified') { $('log-card').open = true; }
    }).catch(function (err) {
      hideProgress();
      global.Host.drainLog().forEach(logLine);
      status(err.message || String(err), 'error');
      $('log-card').open = true;
    }).then(function () { setBusy(false); });
  }

  function unpopCaptions() {
    if (busy) { return; }
    setBusy(true);
    global.Host.popTargets({ cues: cueSpans() }).then(function (res) {
      if (!res.targets.length) { throw new Error('No caption graphics found to take the pop off.'); }
      return global.Host.popClear({ targets: res.targets });
    }).then(function (res) {
      $('pop-result').classList.add('hidden');
      status('Took the pop off ' + res.cleared + ' caption(s).', 'good');
    }).catch(function (err) {
      status(err.message || String(err), 'error');
    }).then(function () {
      global.Host.drainLog().forEach(logLine);
      setBusy(false);
    });
  }

  function saveSrt() {
    if (!cues || !cues.length) { return; }
    try {
      var file = writeSrtToTemp();
      logLine('Saved ' + file);
      status('Saved to ' + file, 'good');
    } catch (e) {
      status('Could not save: ' + e.message, 'error');
    }
  }

  /* ----------------------------------------------------------------- init */

  function wire() {
    $('get-model').addEventListener('click', getModel);

    $('refresh').addEventListener('click', function () {
      invalidateResult();
      refreshEngine();
      refreshSequence();
    });

    $('transcribe').addEventListener('click', transcribe);
    $('revert-edits').addEventListener('click', revertEdits);
    $('replace-all').addEventListener('click', replaceAll);
    $('replace').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); replaceAll(); }
    });
    $('find').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); $('replace').focus(); }
    });
    $('import').addEventListener('click', addToSequence);
    $('save').addEventListener('click', saveSrt);
    $('pop').addEventListener('click', popCaptions);
    $('unpop').addEventListener('click', unpopCaptions);

    $('cancel').addEventListener('click', function () {
      cancelRequested = true;
      try { global.Env.killAll(); } catch (e) {}
      try { global.Parakeet.abortDownloads(); } catch (e2) {}
      $('progress-text').textContent = 'Stopping…';
    });

    $('style').addEventListener('change', function () {
      settings.style = $('style').value;
      applyPreset(settings.style);
      rechunkSoon();
    });

    // Which words are flagged is a reading of the same cues, not a re-shape,
    // so it must not discard corrections to change it.
    var DISPLAY_ONLY = { lowConfidence: 1 };
    var NOT_SHAPE = { popFrames: 1 };
    RANGES.forEach(function (k) {
      $(k).addEventListener('input', function () {
        uiToSettings();
        if (NOT_SHAPE[k]) { return; }
        if (DISPLAY_ONLY[k]) { uncertainCursor = 0; renderPreview(); }
        else { rechunkSoon(); }
      });
    });
    var SHAPE = { splitOnPunctuation: 1, avoidWidows: 1, countRepeats: 1 };
    CHECKS.forEach(function (k) {
      $(k).addEventListener('change', function () {
        uiToSettings();
        if (SHAPE[k]) { rechunkSoon(); }
      });
    });
    $('prompt').addEventListener('change', uiToSettings);
    $('binName').addEventListener('change', uiToSettings);
    $('reset-settings').addEventListener('click', function () {
      applyPreset(settings.style);
      rechunkSoon();
    });

    global.addEventListener('focus', function () { if (!busy) { refreshSequence(true); } });
  }

  function rechunkSoon() {
    if (!words) { return; }
    if (rechunkTimer) { clearTimeout(rechunkTimer); }
    rechunkTimer = setTimeout(function () { rechunkTimer = null; rechunk(); }, 150);
  }

  /**
   * The engine that ships in bin/ is trusted by presence alone: running it to
   * check would load nothing useful and can take seconds while antivirus
   * looks at it for the first time.
   */
  function findSherpa() {
    var Env = global.Env, node = Env.node();
    var name = Env.isWindows ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline';
    var bundled = node.path.join(extensionRoot, 'bin', name);
    if (Env.exists(bundled)) { return bundled; }
    return Env.findBinary('sherpa-onnx-offline', { extensionRoot: extensionRoot, versionArgs: ['--help'] });
  }

  function reportEnvironment() {
    if (!global.Env.hasNode()) {
      logLine('Node.js is not available in this panel; Captionist cannot run its tools.');
      return;
    }
    tools.ffmpeg = global.Env.findBinary('ffmpeg', { extensionRoot: extensionRoot, versionArgs: ['-version'] });
    tools.sherpa = findSherpa();
    tools.parakeetModel = global.Parakeet.findModel(extensionRoot);
    logLine(tools.ffmpeg ? 'ffmpeg: ' + tools.ffmpeg : 'ffmpeg NOT FOUND — audio cannot be read.');
    logLine(tools.sherpa ? 'Speech engine: ' + tools.sherpa : 'Speech engine NOT FOUND — reinstall Captionist.');
    logLine(tools.parakeetModel ? 'Speech model: ' + tools.parakeetModel : 'Speech model not downloaded yet.');
  }

  /**
   * A handle for the screenshot harness and the browser checks, so those run
   * the panel's real rendering and editing paths instead of copies of them.
   * Nothing in the panel reads it.
   */
  global.__panel = {
    load: function (w, c, language) {
      words = w;
      cues = c;
      originalCues = {};
      detectedLanguage = language || '';
      showResult();
    },
    cues: function () { return cues; },
    type: function (index, text) {
      var el = cueField(index);
      if (!el) { return null; }
      el.textContent = text;
      commitEdit(index, el);
      return cues[index];
    }
  };

  function init() {
    loadSettings();
    settingsToUi();
    wire();

    if (!global.CEP.available()) {
      status('This panel only runs inside Premiere Pro.', 'error');
      $('transcribe').disabled = true;
      return;
    }

    global.CEP.applyHostTheme();
    extensionRoot = global.CEP.getSystemPath(global.CEP.SystemPath.EXTENSION);

    global.Host.ping().then(function (info) {
      logLine('Premiere Pro ' + info.app + ' · Captionist ' + info.scriptVersion);
      reportEnvironment();
      refreshEngine();
      return refreshSequence();
    }).catch(function (err) {
      status(err.message || String(err), 'error');
      $('log-card').open = true;
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}(window));
