/*
 * Turns the speech model's tokens into words, and pins each word's edges to
 * where the voice actually starts and stops.
 *
 * Parakeet works in 80 ms steps, so its word times are good to about one or
 * two video frames - fine for a transcript, visibly loose for a caption that
 * should appear the instant someone speaks. But the instants that matter most
 * on screen, where a caption appears and where it goes, almost always sit next
 * to a pause, and a pause is something the audio itself can locate to 10 ms.
 *
 * So each word edge that borders real silence (40 ms or more below the speech
 * threshold, measured on the noise-reduced audio) is moved onto the exact
 * point the voice rises or falls - but only within a short distance of where
 * the model put it, so a gap inside a word can never pull a caption away.
 * Edges with no silence next to them, mid-phrase, keep the model's time.
 */
(function (global) {
  'use strict';

  var PUNCT = /^[.,!?;:\u2026\u3002\uff0c\uff01\uff1f"'\u00bb\u00ab\u201c\u201d\u2019)(\[\]\-\u2013\u2014\u00bf\u00a1]+$/;

  var DEFAULTS = {
    quietHops: 4,          // 40 ms of silence makes a real pause
    startBack: 0.16,       // how far before the model's start to look
    startAhead: 0.20,      // and after it: Parakeet tends to start words early
    endBack: 0.25,
    endAhead: 0.25,
    acrossSilence: 0.6,    // how far an edge may move through pure silence
    minWord: 0.05,
    localWindow: 3,        // seconds either side used to judge "quiet" locally
    minContrast: 12        // dB between room and voice needed to trust an edge
  };

  function percentileOf(values, p) {
    var sorted = Array.prototype.slice.call(values).sort(function (a, b) { return a - b; });
    return sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))))];
  }

  /**
   * The speech threshold for each second of the timeline.
   *
   * One threshold for the whole timeline fails as soon as the background
   * changes - a noisy outdoor shot between two quiet interviews keeps its
   * noise above it, and there is no silence to find. So the threshold is set
   * from the few seconds around each point: a sixth of the way from that
   * stretch's floor to its loud end (higher clips the tails of words),
   * never below the global one, and not at all where voice and room are too
   * close to tell apart.
   */
  function localThresholds(speech, o) {
    var db = speech.db, hop = speech.hop, n = db.length;
    var per = Math.max(1, Math.round(1 / hop)), reach = Math.round(o.localWindow / hop);
    var out = [];
    for (var c = 0; c * per < n; c++) {
      var mid = c * per + (per >> 1);
      var seg = db.subarray ? db.subarray(Math.max(0, mid - reach), Math.min(n, mid + reach))
                            : db.slice(Math.max(0, mid - reach), Math.min(n, mid + reach));
      var floor = percentileOf(seg, 0.1), peak = percentileOf(seg, 0.95);
      if (peak - floor < o.minContrast) { out.push(Infinity); continue; }
      out.push(Math.max(speech.threshold, floor + 0.15 * (peak - floor)));
    }
    return out;
  }

  /**
   * sherpa-onnx prints a token that is one raw byte as "<0xE2>". Runs of
   * those are a UTF-8 character split across tokens; put it back together,
   * keeping the first token's slot so timestamps still line up.
   */
  function decodeBytes(toks) {
    var out = [], i = 0, m;
    var re = /^<0x([0-9A-Fa-f]{2})>$/;
    while (i < toks.length) {
      m = re.exec(String(toks[i]));
      if (!m) { out.push(String(toks[i])); i++; continue; }
      var bytes = [], first = out.length;
      while (i < toks.length && (m = re.exec(String(toks[i])))) { bytes.push(parseInt(m[1], 16)); i++; }
      var text = '';
      try {
        text = decodeURIComponent(bytes.map(function (b) {
          return '%' + (b < 16 ? '0' : '') + b.toString(16);
        }).join(''));
      } catch (e) { text = ''; }
      out.push(text);
      while (out.length < first + bytes.length) { out.push(''); }
    }
    return out;
  }

  /**
   * result - { tokens: [String], timestamps: [sec], durations: [sec] } from
   *          sherpa-onnx. A token beginning with a space (or SentencePiece's
   *          U+2581) starts a new word.
   * offset - seconds to add, for audio decoded in chunks
   */
  function words(result, offset) {
    var out = [], i, tok, start, end, cur = null, pendingSpace = false;
    var toks = decodeBytes(result.tokens || []), ts = result.timestamps || [], ds = result.durations || [];
    var lp = result.ys_log_probs || [];
    offset = offset || 0;
    for (i = 0; i < toks.length; i++) {
      tok = String(toks[i]);
      start = offset + Number(ts[i]);
      end = start + (ds[i] !== undefined ? Number(ds[i]) : 0.08);
      var p = typeof lp[i] === 'number' ? Math.exp(lp[i]) : 1;
      // A bare space token still marks the next piece as a new word.
      var fresh = /^[\s\u2581]/.test(tok) || pendingSpace;
      var clean = tok.replace(/^[\s\u2581]+/, '');
      pendingSpace = !clean && /^[\s\u2581]/.test(tok);
      if (!clean) { continue; }
      if (fresh || !cur) {
        cur = { text: clean, start: start, end: end, confidence: p };
        out.push(cur);
      } else {
        cur.text += clean;
        // A trailing full stop is given the length of the pause after it;
        // that is not part of the word.
        if (end > cur.end && !PUNCT.test(clean)) { cur.end = end; }
        if (p < cur.confidence) { cur.confidence = p; }
      }
    }
    // A word cannot run into the next one.
    for (i = 0; i < out.length - 1; i++) {
      if (out[i].end > out[i + 1].start) { out[i].end = out[i + 1].start; }
      if (out[i].end - out[i].start < 0.02) { out[i].end = out[i].start + 0.02; }
    }
    return out;
  }

  /**
   * words  - [{ text, start, end }], in order
   * speech - a Speech.map(): { db, hop, threshold }
   * returns new word objects; the input is left alone
   */
  function snap(list, speech, settings) {
    var o = {}, k;
    for (k in DEFAULTS) { if (DEFAULTS.hasOwnProperty(k)) { o[k] = DEFAULTS[k]; } }
    if (settings) { for (k in settings) { if (settings.hasOwnProperty(k)) { o[k] = settings[k]; } } }

    var out = list.map(function (w) {
      var c = {}; for (var key in w) { if (w.hasOwnProperty(key)) { c[key] = w[key]; } } return c;
    });
    if (!speech || !speech.db || !speech.db.length) { return out; }

    var db = speech.db, hop = speech.hop, q = o.quietHops, n = db.length;
    var levels = localThresholds(speech, o), per = Math.max(1, Math.round(1 / hop)), thr;
    function loud(h) { return h >= 0 && h < n && db[h] >= thr; }
    function quietRun(from, to) {          // every hop in [from, to) is quiet
      for (var h = from; h < to; h++) { if (h < 0 || h >= n || db[h] >= thr) { return false; } }
      return true;
    }

    for (var i = 0; i < out.length; i++) {
      var w = out[i];
      thr = levels[Math.min(levels.length - 1, Math.max(0, Math.floor(w.start / hop / per)))];
      if (thr === Infinity) { continue; }
      var prevEnd = i > 0 ? list[i - 1].end : -Infinity;
      var nextStart = i + 1 < out.length ? list[i + 1].start : Infinity;

      // start: a rise out of real silence, nearest the model's guess
      var best = null, h, a, b;
      a = Math.max(q, Math.floor((w.start - o.startBack) / hop));
      b = Math.min(n - 1, Math.ceil((w.start + Math.max(o.startAhead, o.acrossSilence)) / hop));
      for (h = a; h <= b; h++) {
        // Moving a start later shortens the word, which is only right when
        // the model's start sits in the pause itself - otherwise the "pause"
        // is a gap inside the phrase, like the closure before a hard consonant.
        var later = h * hop > w.start;
        if (loud(h) && quietRun(h - q, h) && h * hop >= prevEnd - 0.02 &&
            (!later || quietRun(Math.floor(w.start / hop), h)) &&
            (h * hop <= w.start + o.startAhead || quietRun(Math.floor(w.start / hop), h))) {
          if (best === null || Math.abs(h * hop - w.start) < Math.abs(best * hop - w.start)) { best = h; }
        }
      }
      if (best !== null) { w.start = best * hop; w.snappedStart = true; }

      // end: the last loud hop before real silence, nearest the model's guess
      best = null;
      a = Math.max(0, Math.floor((w.end - Math.max(o.endBack, o.acrossSilence)) / hop));
      b = Math.min(n - 1, Math.ceil((w.end + o.endAhead) / hop));
      for (h = a; h <= b; h++) {
        var t = (h + 1) * hop;
        var earlier = t < w.end;
        if (loud(h) && quietRun(h + 1, h + 1 + q) && t <= nextStart + 0.02 && t >= w.start + o.minWord &&
            (!earlier || quietRun(h + 1, Math.ceil(w.end / hop))) &&
            (t >= w.end - o.endBack || quietRun(h + 1, Math.ceil(w.end / hop)))) {
          if (best === null || Math.abs(t - w.end) < Math.abs((best + 1) * hop - w.end)) { best = h; }
        }
      }
      if (best !== null) { w.end = (best + 1) * hop; w.snappedEnd = true; }
    }

    // Keep order and a minimum length, without ever creating an overlap.
    for (i = 0; i < out.length; i++) {
      if (i && out[i].start < out[i - 1].end) { out[i].start = out[i - 1].end; }
      var room = i + 1 < out.length ? out[i + 1].start : Infinity;
      if (out[i].end - out[i].start < o.minWord) { out[i].end = Math.min(out[i].start + o.minWord, Math.max(room, out[i].start + 0.02)); }
      if (out[i].end > room && room > out[i].start) { out[i].end = room; }
    }
    return out;
  }

  /**
   * "no no no" -> one word, "no x3", spanning all three.
   *
   * Repeats are real speech and stay in, but three identical words in a row
   * waste a short caption, so they are shown once with a count. Only the
   * same word straight after itself (ignoring case and punctuation) with no
   * real pause between - a "no." then a second "no" two seconds later are
   * two answers, not a repeat. The space before the count is a no-break
   * space, so a caption never wraps between a word and its count.
   */
  function countRepeats(list, settings) {
    var maxGap = (settings && settings.maxGap !== undefined) ? settings.maxGap : 0.6;
    var key = function (t) { return String(t).toLowerCase().replace(/[^\w\u00c0-\uffff']+/g, ''); };
    var out = [], i = 0;
    while (i < list.length) {
      var j = i + 1, k = key(list[i].text);
      while (k && j < list.length && key(list[j].text) === k && list[j].start - list[j - 1].end <= maxGap) { j++; }
      var n = j - i;
      if (n === 1) { out.push(list[i]); i++; continue; }
      var first = list[i], last = list[j - 1], c = {}, prop;
      for (prop in first) { if (first.hasOwnProperty(prop)) { c[prop] = first[prop]; } }
      var bare = String(first.text).replace(/[.,!?;:\u2026"')\]]+$/, '');
      var tail = (String(last.text).match(/[.,!?;:\u2026"')\]]+$/) || [''])[0];
      c.text = bare + '\u00a0x' + n + tail;
      c.end = last.end;
      c.repeats = n;
      c.snappedEnd = last.snappedEnd;
      for (var m = i; m < j; m++) { if (list[m].confidence < c.confidence) { c.confidence = list[m].confidence; } }
      out.push(c);
      i = j;
    }
    return out;
  }

  global.Align = { words: words, snap: snap, countRepeats: countRepeats, decodeBytes: decodeBytes, DEFAULTS: DEFAULTS };
}(window));
