/*
 * The pop: each caption scales in over two or three frames, checked against
 * what Premiere actually renders.
 *
 * Writing keyframes is easy. Knowing they work is not. The scripting reference
 * never says what clock a keyframe time is measured on, the answer differs
 * between kinds of clip, and keys on the wrong clock either do nothing or hold
 * the caption at a shrunken size for its whole life. Earlier versions of
 * Captionist guessed, and the guesses rendered as invisible captions.
 *
 * So this does not guess. On one caption it:
 *
 *   1. exports a frame with the caption and one without, through Premiere's
 *      own renderer. The difference between them is the caption: its size
 *      and where it sits on screen.
 *   2. tries each candidate clock with an unmistakable test animation - the
 *      caption held at 40% for its first frames, then 100% - and keeps the
 *      clock under which the exported frames really show 40%, then 100%.
 *   3. pops every caption on that clock, then exports the pop frame by frame
 *      and compares the rendered size with what was asked for.
 *
 * A clock that cannot be confirmed is never left in place: every caption is
 * put back to rest and the panel says what was measured.
 *
 * The pop scales around the caption's own centre, measured in step 1, rather
 * than the middle of the frame - otherwise a caption at the bottom of the
 * screen would jump upwards as it grew.
 */
(function (global) {
  'use strict';

  var TPS = 254016000000;
  var CLOCKS = ['media', 'sequence', 'local', 'local3600'];
  var PROBE_SCALE = 40;
  var DIFF = 48;               // summed RGB difference that counts as "caption here"

  /**
   * The pop curve over `frames` frames: small, a touch past full size, settled.
   * Times are in frames from the caption's first frame.
   */
  function curve(frames) {
    var L = Math.max(1, Number(frames) || 2.5);
    return [
      { f: 0, scale: 70 },
      { f: L * 0.6, scale: 106 },
      { f: L, scale: 100 }
    ];
  }

  /** What Premiere should show on a given frame, with linear keyframes. */
  function valueAt(keys, f) {
    if (f <= keys[0].f) { return keys[0].scale; }
    for (var i = 1; i < keys.length; i++) {
      if (f <= keys[i].f) {
        var a = keys[i - 1], b = keys[i];
        return a.scale + (b.scale - a.scale) * (f - a.f) / (b.f - a.f);
      }
    }
    return keys[keys.length - 1].scale;
  }

  /**
   * Where two renders of the same frame differ: the caption.
   * Returns { x0, y0, x1, y1, w, h, cx, cy } with cx/cy as fractions of the
   * frame, or null when nothing differs.
   */
  function measure(on, off) {
    if (!on || !off || on.width !== off.width || on.height !== off.height) { return null; }
    var w = on.width, h = on.height, a = on.data, b = off.data;
    var x0 = w, y0 = h, x1 = -1, y1 = -1, count = 0, x, y, o;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        o = (y * w + x) * 4;
        if (Math.abs(a[o] - b[o]) + Math.abs(a[o + 1] - b[o + 1]) + Math.abs(a[o + 2] - b[o + 2]) > DIFF) {
          count++;
          if (x < x0) { x0 = x; }
          if (x > x1) { x1 = x; }
          if (y < y0) { y0 = y; }
          if (y > y1) { y1 = y; }
        }
      }
    }
    if (count < 20) { return null; }
    return {
      x0: x0, y0: y0, x1: x1, y1: y1,
      w: x1 - x0 + 1, h: y1 - y0 + 1,
      cx: (x0 + x1 + 1) / 2 / w, cy: (y0 + y1 + 1) / 2 / h
    };
  }

  function longest(targets) {
    var best = targets[0], i;
    for (i = 1; i < targets.length; i++) {
      if (Number(targets[i].end) - Number(targets[i].start) > Number(best.end) - Number(best.start)) { best = targets[i]; }
    }
    return best;
  }

  /**
   * env = {
   *   host:      { popTargets, popShow, popExport, popPlayer, popKeys, popClear }
   *              (promise-returning),
   *   readFrame: function (path) -> Promise<{ width, height, data } | null>,
   *              resolves only once the exported file is complete,
   *   framePath: function (name) -> full path for an exported frame,
   *   settle:    function (ms) -> Promise, a pause (defaults to setTimeout),
   *   log:       function (msg),
   *   progress:  function (fraction, msg)
   * }
   * opts = { cues: [[start, end] seconds], frames: pop length in frames }
   *
   * Resolves to a report:
   *   { status: 'verified' | 'mismatch' | 'failed' | 'unchecked', clock, popped, rows, center, message }
   * 'verified' means every frame of the pop rendered within tolerance.
   * 'unchecked' means Premiere would not export frames at all (Premiere 26
   * refuses the call), so the pop was applied on the best-supported clock
   * and the editor is asked to look.
   */
  function run(env, opts) {
    var host = env.host, log = env.log || function () {}, progress = env.progress || function () {};
    var popFrames = Number(opts.frames) || 2.5;
    var keys = curve(popFrames);
    var info, probe, tpf, fps, startTicks, mid, center, ref, offAt = {};
    var tagN = 0;
    var touched = false;       // keyframes may be on the probe caption
    var hidden = false;        // the probe caption is switched off right now
    var playhead = null;       // where the playhead was, to put it back
    var settle = env.settle || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    function ticksAt(frame) { return String(startTicks + Math.round(frame * tpf)); }

    function setHidden(on) {
      if (hidden === on) { return Promise.resolve(); }
      return host.popShow({ target: probe, hidden: on }).then(function () {
        hidden = on;
        return settle(150);            // let Premiere finish with the change
      });
    }

    /**
     * Strictly one frame at a time: export, wait until the file is complete,
     * only then touch anything else. Premiere may still be rendering after
     * the export call returns, and the timeline must not change under it.
     */
    function render(frames, hide) {
      var out = [];
      var chain = setHidden(!!hide);
      frames.forEach(function (f) {
        chain = chain.then(function () {
          tagN++;
          var file = env.framePath('captionist-pop-' + tagN);
          return host.popExport({ time: ticksAt(f), path: file }).then(function (res) {
            return res.exported ? env.readFrame(file) : null;
          }).then(function (img) { out.push(img); });
        });
      });
      return chain.then(function () { return setHidden(false); }).then(function () { return out; });
    }

    /** Rendered size of the caption on these frames, as a percentage of full size. */
    function sizes(frames) {
      return render(frames, false).then(function (imgs) {
        return frames.map(function (f, i) {
          var m = measure(imgs[i], offAt[f]);
          return m ? 100 * m.w / ref.w : 0;
        });
      });
    }

    function backgrounds(frames) {
      var need = frames.filter(function (f) { return !offAt[f]; });
      if (!need.length) { return Promise.resolve(); }
      return render(need, true).then(function (imgs) {
        need.forEach(function (f, i) { offAt[f] = imgs[i]; });
      });
    }

    function secondsKeys(list) {
      return list.map(function (k) { return { t: k.f * tpf / TPS, scale: k.scale }; });
    }

    function tryClock(i) {
      if (i >= CLOCKS.length) { return Promise.resolve(null); }
      var clock = CLOCKS[i];
      progress(0.25 + 0.4 * i / CLOCKS.length, 'Checking keyframe timing (' + clock + ')');
      var test = [{ f: 0, scale: PROBE_SCALE }, { f: 2, scale: PROBE_SCALE }, { f: 3, scale: 100 }];
      touched = true;
      return host.popKeys({ targets: [probe], clock: clock, keys: secondsKeys(test), center: center })
        .then(function () { return sizes([0, mid]); })
        .then(function (s) {
          var ok = Math.abs(s[0] - PROBE_SCALE) < 10 && Math.abs(s[1] - 100) < 6;
          log('Keyframe clock "' + clock + '": first frame rendered at ' + s[0].toFixed(0) +
              '%, middle at ' + s[1].toFixed(0) + '% (want ' + PROBE_SCALE + '% then 100%)' +
              (ok ? ' - this is the one.' : '.'));
          return ok ? clock : tryClock(i + 1);
        });
    }

    progress(0.02, 'Finding the caption graphics');
    return host.popPlayer({}).then(function (p) {
      playhead = p.time;
      return host.popTargets({ cues: opts.cues || [], cueStarts: opts.cueStarts || [] });
    }).then(function (res) {
      info = res;
      if (!info.targets.length) {
        throw new Error('No caption graphics found. In Premiere, select the captions and choose ' +
                        'Graphics and Titles › Upgrade Caption to Graphic, then press Pop again.');
      }
      tpf = Number(info.ticksPerFrame);
      fps = TPS / tpf;
      probe = longest(info.targets);
      startTicks = Number(probe.start);
      var durFrames = Math.round((Number(probe.end) - startTicks) / tpf);
      if (durFrames < 8) {
        throw new Error('The captions are too short to check the pop on (the longest is ' + durFrames + ' frames).');
      }
      mid = Math.floor(durFrames / 2);
      log('Popping ' + info.targets.length + ' caption graphic(s) (' +
          (info.source === 'selection' ? 'your selection' : 'matched to the captions') + '); checking on the one at ' +
          (startTicks / TPS).toFixed(2) + 's.');
      return host.popClear({ targets: [probe], recenter: false });
    }).then(function () {
      progress(0.1, 'Rendering the caption to measure it');
      return backgrounds([0, mid]);
    }).then(function () {
      return render([mid], false);
    }).then(function (imgs) {
      if (!imgs[0] && !offAt[mid] && !offAt[0]) {
        return unchecked();
      }
      ref = measure(imgs[0], offAt[mid]);
      if (!ref) {
        throw new Error('Premiere exported frames, but the caption did not show up in them, so the pop ' +
                        'could not be checked. Nothing was changed.');
      }
      center = [ref.cx, ref.cy];
      log('Caption measured at ' + ref.w + '×' + ref.h + ' px, centred at ' +
          Math.round(ref.cx * 100) + '% across, ' + Math.round(ref.cy * 100) + '% down.');
      return tryClock(0);
    }).then(function (clock) {
      if (clock && typeof clock === 'object') { return clock; }     // the unchecked report
      if (!clock) {
        return host.popClear({ targets: info.targets }).then(function () {
          return {
            status: 'failed', clock: null, popped: 0, rows: [], center: center,
            message: 'Premiere accepted the keyframes but did not render them on any clock tried, so ' +
                     'nothing was popped and every caption was put back as it was. Some versions of ' +
                     'Premiere ignore keyframes set from a script.'
          };
        });
      }
      progress(0.7, 'Popping ' + info.targets.length + ' caption(s)');
      var applied;
      return host.popKeys({ targets: info.targets, clock: clock, keys: secondsKeys(keys), center: center })
        .then(function (res) {
          applied = res;
          if (res.failed) { log(res.failed + ' caption(s) could not be popped: ' + res.firstError); }
          progress(0.8, 'Checking the pop frame by frame');
          var frames = [], f;
          for (f = 0; f <= Math.ceil(popFrames) + 1; f++) { frames.push(f); }
          return backgrounds(frames).then(function () { return sizes(frames); }).then(function (got) {
            return frames.map(function (fr, i) {
              return { frame: fr, want: valueAt(keys, fr), got: got[i] };
            });
          });
        })
        .then(function (rows) {
          var bad = rows.filter(function (r) { return Math.abs(r.got - r.want) > 6; });
          rows.forEach(function (r) {
            log('  frame ' + r.frame + ': asked ' + r.want.toFixed(0) + '%, rendered ' + r.got.toFixed(0) + '%');
          });
          progress(1, 'Done');
          touched = false;
          return {
            status: bad.length ? 'mismatch' : 'verified',
            clock: clock,
            popped: applied.written,
            rows: rows,
            center: center,
            message: bad.length
              ? 'The pop is on, but ' + bad.length + ' frame(s) rendered differently from what was asked - see Details.'
              : 'Popped ' + applied.written + ' caption(s), checked frame by frame in Premiere’s own render.'
          };
        });
    }).then(function (report) {
      return restore().then(function () { return report; });
    }, function (err) {
      // Never leave a half-finished experiment on the timeline: the caption
      // switched off, test keyframes on it, or the playhead somewhere else.
      return restore().then(function () {
        if (!touched || !info) { return null; }
        return host.popClear({ targets: info.targets });
      }).then(function () { throw err; }, function () { throw err; });
    });

    /**
     * Premiere would not export a single frame, so nothing can be measured.
     * Leaving the editor with no pop at all helps nobody: apply it on the
     * clock Premiere itself keeps keyframes on - the clip's media time - and
     * say plainly that it is unchecked and how to undo it.
     */
    function unchecked() {
      log('Premiere would not export frames to check the pop (this is how Premiere 26 behaves), ' +
          'so it was applied without the check.');
      touched = true;
      return host.popKeys({ targets: info.targets, clock: 'media', keys: secondsKeys(keys), center: null })
        .then(function (res) {
          touched = false;
          if (res.failed) { log(res.failed + ' caption(s) could not be popped: ' + res.firstError); }
          progress(1, 'Done');
          return {
            status: 'unchecked', clock: 'media', popped: res.written, rows: [], center: null,
            message: 'Popped ' + res.written + ' caption(s), but Premiere would not export frames to check it. ' +
                     'Play the first caption: if it does not pop, press Remove pop and send the Details log.'
          };
        });
    }

    function restore() {
      var step = Promise.resolve();
      if (hidden && probe) {
        step = step.then(function () { return host.popShow({ target: probe, hidden: false }); })
                   .then(function () { hidden = false; }, function () {});
      }
      if (playhead !== null) {
        step = step.then(function () { return host.popPlayer({ time: playhead }); }).then(null, function () {});
      }
      return step;
    }
  }

  /**
   * Reads a frame Premiere exported. exportFramePNG may still be writing when
   * the script returns, and Premiere 25.3 names the file "name.png.png", so
   * this looks for each spelling and waits until the file stops growing.
   *
   * fs and zlib are Node's; inside CEP they come from Env.node().
   */
  function fileReader(fs, zlib, opts) {
    var timeout = (opts && opts.timeoutMs) || 20000;
    var poll = (opts && opts.pollMs) || 100;
    var wait = (opts && opts.setTimeout) || setTimeout;
    return function (base) {
      var names = [base + '.png', base + '.png.png', base];
      var waited = 0, lastSize = -1;
      return new Promise(function (resolve) {
        function look() {
          var found = null, i, size = -1;
          for (i = 0; i < names.length; i++) {
            try { var st = fs.statSync(names[i]); if (st.isFile()) { found = names[i]; size = st.size; break; } } catch (e) {}
          }
          if (found && size > 0 && size === lastSize) {
            try {
              var img = global.Png.decode(new Uint8Array(fs.readFileSync(found)), function (b) {
                return new Uint8Array(zlib.inflateSync(b));
              });
              try { fs.unlinkSync(found); } catch (e2) {}
              resolve(img);
            } catch (e3) { resolve(null); }
            return;
          }
          lastSize = size;
          waited += poll;
          if (waited > timeout) { resolve(null); return; }
          wait(look, poll);
        }
        look();
      });
    };
  }

  global.Pop = {
    run: run,
    curve: curve,
    valueAt: valueAt,
    measure: measure,
    fileReader: fileReader,
    CLOCKS: CLOCKS
  };
}(window));
