/*
 * Takes the background out of the timeline audio before the engine hears it.
 *
 * Two stages, both aimed at keeping the voice and losing everything else:
 *
 *   1. Speech band. Rumble, handling noise and mains hum live below 80 Hz,
 *      where there is no speech at all, so a steep high-pass removes them for
 *      free. A gentle low-pass at 7.6 kHz keeps every consonant the engine's
 *      16 kHz input can carry and drops the hiss above.
 *
 *   2. Noise profile. The quietest stretches of the timeline are the room on
 *      its own - fan, air conditioning, preamp hiss, a fridge. Their spectrum
 *      is measured, and every short slice of the audio then has that much
 *      subtracted, frequency by frequency. Where the voice is far louder than
 *      the room it passes untouched; where a frequency holds only room, it is
 *      turned down by up to `reductionDb`.
 *
 * The turning-down is capped rather than total on purpose. Removing noise
 * completely is what produces the warbling "underwater" sound, and a speech model
 * copes with a little steady noise far better than with that.
 *
 * Steady noise is what this removes. Music, crosstalk or a dog barking are
 * not steady, and are left for the hallucination guard to deal with.
 */
(function (global) {
  'use strict';

  var N = 512;                 // 32 ms at 16 kHz
  var HOP = N / 2;
  var DEFAULTS = {
    reductionDb: 15,           // most a noise-only frequency is turned down
    overSubtract: 2,           // how firmly the profile is subtracted
    quietShare: 0.15,          // fraction of the timeline treated as room tone
    highPassHz: 80,
    lowPassHz: 7600
  };

  /* --------------------------------------------------------------- filters */

  /** RBJ cookbook biquad, applied in place. */
  function biquad(x, rate, type, freq, q) {
    var w = 2 * Math.PI * freq / rate;
    var cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
    var b0, b1, b2;
    if (type === 'high') {
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
    } else {
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
    }
    var a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;

    var x1 = 0, x2 = 0, y1 = 0, y2 = 0, i, v, y;
    for (i = 0; i < x.length; i++) {
      v = x[i];
      y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      x[i] = y;
    }
  }

  /* ------------------------------------------------------------------- FFT */

  var rev = new Uint16Array(N);
  var cosT = new Float64Array(N / 2), sinT = new Float64Array(N / 2);
  var win = new Float64Array(N);
  (function () {
    var bits = Math.round(Math.log(N) / Math.LN2), i, j, r;
    for (i = 0; i < N; i++) {
      r = 0;
      for (j = 0; j < bits; j++) { r = (r << 1) | ((i >> j) & 1); }
      rev[i] = r;
    }
    for (i = 0; i < N / 2; i++) {
      cosT[i] = Math.cos(2 * Math.PI * i / N);
      sinT[i] = Math.sin(2 * Math.PI * i / N);
    }
    // Square-root periodic Hann on both analysis and synthesis: the product is
    // a Hann window, which sums to exactly 1 at 50% overlap, so audio the gain
    // leaves alone comes back bit for bit (to rounding).
    for (i = 0; i < N; i++) { win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); }
  }());

  /** In-place radix-2 FFT. inverse=true computes the unscaled inverse. */
  function fft(re, im, inverse) {
    var i, j, t, size, half, step, k, wr, wi, tr, ti, a, b;
    for (i = 0; i < N; i++) {
      j = rev[i];
      if (j > i) {
        t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (size = 2; size <= N; size <<= 1) {
      half = size >> 1;
      step = N / size;
      for (i = 0; i < N; i += size) {
        for (k = 0; k < half; k++) {
          wr = cosT[k * step];
          wi = inverse ? sinT[k * step] : -sinT[k * step];
          a = i + k; b = a + half;
          tr = re[b] * wr - im[b] * wi;
          ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }

  /* ----------------------------------------------------------------- clean */

  function frameEnergy(x, start) {
    var e = 0, i, v;
    for (i = 0; i < N; i++) { v = (start + i < x.length) ? x[start + i] : 0; e += v * v; }
    return e;
  }

  /** Average power spectrum of the quietest frames that are not digital silence. */
  function noiseProfile(x, frames, share) {
    var energies = [], f;
    for (f = 0; f < frames; f++) {
      var e = frameEnergy(x, f * HOP);
      // Gaps in the timeline are exact zeros, not room tone.
      if (e > 1e-10 * N) { energies.push({ f: f, e: e }); }
    }
    if (energies.length < 8) { return null; }
    energies.sort(function (a, b) { return a.e - b.e; });

    var take = Math.max(4, Math.floor(energies.length * share));
    var bins = N / 2 + 1;
    var profile = new Float64Array(bins);
    var re = new Float64Array(N), im = new Float64Array(N), i, k, start;
    for (k = 0; k < take; k++) {
      start = energies[k].f * HOP;
      for (i = 0; i < N; i++) {
        re[i] = (start + i < x.length ? x[start + i] : 0) * win[i];
        im[i] = 0;
      }
      fft(re, im, false);
      for (i = 0; i < bins; i++) { profile[i] += (re[i] * re[i] + im[i] * im[i]) / take; }
    }
    return { power: profile, frames: take, level: energies[Math.floor(take / 2)].e / N };
  }

  /**
   * samples - Float32Array, mono
   * rate    - its sample rate
   * opts    - see DEFAULTS, plus onProgress(fraction) and isCancelled()
   * resolves to { samples, noiseDb, reductionDb, profiled }
   *
   * Works in slices so the panel keeps painting during an hour of audio.
   */
  function clean(samples, rate, opts) {
    var o = {}, k;
    for (k in DEFAULTS) { if (DEFAULTS.hasOwnProperty(k)) { o[k] = DEFAULTS[k]; } }
    if (opts) { for (k in opts) { if (opts.hasOwnProperty(k) && opts[k] !== undefined) { o[k] = opts[k]; } } }

    var x = new Float32Array(samples);
    biquad(x, rate, 'high', o.highPassHz, 0.5412);       // two stages make a
    biquad(x, rate, 'high', o.highPassHz, 1.3066);       // 4th-order Butterworth
    if (o.lowPassHz < rate / 2) { biquad(x, rate, 'low', o.lowPassHz, 0.7071); }

    var frames = Math.ceil(x.length / HOP) + 1;
    var profile = noiseProfile(x, frames, o.quietShare);
    if (!profile) {
      return Promise.resolve({ samples: x, noiseDb: -Infinity, reductionDb: 0, profiled: false });
    }

    var bins = N / 2 + 1;
    var floorGain = Math.pow(10, -o.reductionDb / 20);
    var out = new Float32Array(x.length);
    var re = new Float64Array(N), im = new Float64Array(N);
    var gain = new Float64Array(bins), prev = new Float64Array(bins), smooth = new Float64Array(bins);
    for (k = 0; k < bins; k++) { prev[k] = 1; }

    var f = 0;
    var SLICE = 4000;

    return new Promise(function (resolve, reject) {
      function slice() {
        if (o.isCancelled && o.isCancelled()) { reject(new Error('Cancelled.')); return; }
        var stop = Math.min(frames, f + SLICE), i, start, p, g;
        for (; f < stop; f++) {
          start = f * HOP - HOP;                  // first frame overlaps the start
          for (i = 0; i < N; i++) {
            var s = start + i;
            re[i] = (s >= 0 && s < x.length ? x[s] : 0) * win[i];
            im[i] = 0;
          }
          fft(re, im, false);

          for (i = 0; i < bins; i++) {
            p = re[i] * re[i] + im[i] * im[i];
            g = p > 0 ? 1 - o.overSubtract * profile.power[i] / p : 0;
            g = g > 0 ? Math.sqrt(g) : 0;
            if (g < floorGain) { g = floorGain; }
            // Open instantly so a word's attack is never dulled; close gently
            // so the gain does not flicker, which is what sounds like warbling.
            if (g < prev[i]) { g = prev[i] * 0.55 + g * 0.45; }
            gain[i] = g;
          }
          for (i = 0; i < bins; i++) {
            smooth[i] = (gain[i > 0 ? i - 1 : 0] + 2 * gain[i] + gain[i < bins - 1 ? i + 1 : i]) / 4;
            prev[i] = gain[i];
          }
          for (i = 0; i < bins; i++) {
            re[i] *= smooth[i]; im[i] *= smooth[i];
            if (i > 0 && i < N / 2) {             // keep the spectrum conjugate-symmetric
              re[N - i] = re[i]; im[N - i] = -im[i];
            }
          }
          fft(re, im, true);
          for (i = 0; i < N; i++) {
            var t = start + i;
            if (t >= 0 && t < out.length) { out[t] += re[i] / N * win[i]; }
          }
        }
        if (o.onProgress) { o.onProgress(f / frames); }
        if (f < frames) { setTimeout(slice, 0); return; }
        resolve({
          samples: out,
          noiseDb: 10 * Math.log(Math.max(1e-12, profile.level)) / Math.LN10,
          reductionDb: o.reductionDb,
          profiled: true
        });
      }
      slice();
    });
  }

  global.Denoise = { clean: clean, DEFAULTS: DEFAULTS, _biquad: biquad };
}(window));
