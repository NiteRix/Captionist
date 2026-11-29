/*
 * A small stand-in for Premiere, enough to run Captionist's pop end to end:
 * the real Captionist.jsx on one side, the real pop.js and png.js on the
 * other, and between them a timeline that genuinely renders.
 *
 * Caption graphics are drawn into actual PNG files by exportFramePNG, with
 * Motion's scale, position and anchor point applied exactly as the keyframes
 * say. Which clock those keyframes are read on is the one thing Adobe does not
 * document, so it is a hidden switch here - `trueClock` - and the code under
 * test has to discover it from the rendered frames alone. `trueClock: 'none'`
 * plays the reported Premiere 26 behaviour: keys are stored, never rendered.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import vm from 'node:vm';

export const TPS = 254016000000;

/* ---------------------------------------------------------------- PNG out */

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, 'ascii'); Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 8 + data.length);
  return out;
}
/** RGB PNG, cycling through all five row filters so the decoder meets each. */
export function encodePng(w, h, rgb, level) {
  const stride = w * 3, raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const f = y % 5, row = y * stride, out = y * (stride + 1);
    raw[out] = f;
    for (let x = 0; x < stride; x++) {
      const v = rgb[row + x], a = x >= 3 ? rgb[row + x - 3] : 0, b = y ? rgb[row - stride + x] : 0, c = (x >= 3 && y) ? rgb[row - stride + x - 3] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      raw[out + 1 + x] = (v - p) & 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, level === undefined ? {} : { level })), chunk('IEND', Buffer.alloc(0))]);
}

/* ------------------------------------------------------------- the fake */

export function createPremiere(opts) {
  const o = Object.assign({ fps: 30, width: 640, height: 360, trueClock: 'media', graphicInPointSec: 3600,
                            doublePng: false, pngLevel: undefined, asyncExportMs: 0,
                            exportThrows: false }, opts);
  const tpf = Math.round(TPS / o.fps);
  const W = o.width, H = o.height;

  function TimeImpl() { this._t = 0; }
  Object.defineProperty(TimeImpl.prototype, 'ticks', { get() { return String(this._t); }, set(v) { this._t = Number(v); } });
  Object.defineProperty(TimeImpl.prototype, 'seconds', { get() { return this._t / TPS; }, set(v) { this._t = Math.round(Number(v) * TPS); } });
  const timeOf = (ticks) => { const t = new TimeImpl(); t._t = ticks; return t; };
  const secOf = (t) => (t && t._t !== undefined) ? t._t / TPS : Number(t);

  function param(name, value) {
    const p = { displayName: name, value, keys: null };
    return Object.assign(p, {
      getValue: () => p.value,
      setValue(v) { if (p.keys) throw new Error('time-varying'); p.value = v; },
      isTimeVarying: () => !!p.keys,
      setTimeVarying(on) { p.keys = on ? (p.keys || []) : null; },
      addKey(t) { if (!p.keys) throw new Error('not time-varying'); },
      setValueAtKey(t, v) {
        if (!p.keys) throw new Error('not time-varying');
        const s = secOf(t), k = p.keys.find((x) => Math.abs(x.t - s) < 1e-9);
        if (k) k.v = v; else { p.keys.push({ t: s, v }); p.keys.sort((a, b) => a.t - b.t); }
      },
      getKeys: () => (p.keys || []).map((k) => timeOf(Math.round(k.t * TPS))),
      at(apiSec) {
        if (!p.keys || !p.keys.length) return p.value;
        const k = p.keys;
        if (apiSec <= k[0].t) return k[0].v;
        for (let i = 1; i < k.length; i++) {
          if (apiSec <= k[i].t) { const a = k[i - 1], b = k[i]; return a.v + (b.v - a.v) * (apiSec - a.t) / (b.t - a.t); }
        }
        return k[k.length - 1].v;
      }
    });
  }

  const tracks = [];   // video tracks: { clips: [...] }
  let player = 0;
  const ops = { exports: 0 };

  function makeClip(trackIndex, spec) {
    const c = Object.assign({ disabled: false, selected: false, inSec: 0, media: '' }, spec);
    const motion = { displayName: 'Motion', props: [
      param('Position', [0.5, 0.5]), param('Scale', 100), param('Scale Width', 100),
      param('Rotation', 0), param('Anchor Point', [0.5, 0.5])
    ] };
    const opacity = { displayName: 'Opacity', props: [param('Opacity', 100)] };
    const coll = (list) => { const a = list.map((x) => x); a.numItems = a.length; return a; };
    c.motion = motion;
    c.dom = {
      get start() { return timeOf(c.startF * tpf); },
      get end() { return timeOf(c.endF * tpf); },
      get inPoint() { return timeOf(Math.round(c.inSec * TPS)); },
      get disabled() { return c.disabled; },
      set disabled(v) {
        if (ops.inFlight) { ops.changedWhileRendering = (ops.changedWhileRendering || 0) + 1; }
        c.disabled = !!v;
      },
      isSelected: () => c.selected,
      projectItem: { getMediaPath: () => c.media },
      components: coll([opacity, motion].map((comp) => ({ displayName: comp.displayName, properties: coll(comp.props) })))
    };
    tracks[trackIndex].clips.push(c);
    return c;
  }

  /** Scale, position and anchor that apply at timeline frame f, on the true clock. */
  function motionAt(c, f) {
    const local = (f - c.startF) / o.fps;
    const base = { media: c.inSec, sequence: c.startF / o.fps, local: 0, local3600: 3600 }[o.trueClock];
    const prop = (n) => c.motion.props.find((p) => p.displayName === n);
    const api = base === undefined ? null : base + local;
    const val = (p) => (api === null ? p.value : p.at(api));
    return { scale: val(prop('Scale')), pos: val(prop('Position')), anchor: val(prop('Anchor Point')) };
  }

  /** The caption: a white block of "letters" centred low in the frame. */
  const TEXT = { cx: 0.5, cy: 0.86, w: 0.42, h: 0.07 };

  function render(f) {
    const rgb = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      rgb[i] = (x + f * 3) & 127; rgb[i + 1] = (y + f) & 127; rgb[i + 2] = 60;     // moving picture
    }
    for (const t of tracks) for (const c of t.clips) {
      if (c.disabled || c.media || f < c.startF || f >= c.endF) continue;
      const m = motionAt(c, f), s = m.scale / 100;
      // graphic space -> screen: pos + (q - anchor) * scale, all in pixels
      const map = (qx, qy) => [m.pos[0] * W + (qx - m.anchor[0] * W) * s, m.pos[1] * H + (qy - m.anchor[1] * H) * s];
      const [x0, y0] = map((TEXT.cx - TEXT.w / 2) * W, (TEXT.cy - TEXT.h / 2) * H);
      const [x1, y1] = map((TEXT.cx + TEXT.w / 2) * W, (TEXT.cy + TEXT.h / 2) * H);
      for (let y = Math.max(0, Math.round(y0)); y < Math.min(H, Math.round(y1)); y++)
        for (let x = Math.max(0, Math.round(x0)); x < Math.min(W, Math.round(x1)); x++) {
          const i = (y * W + x) * 3; rgb[i] = rgb[i + 1] = rgb[i + 2] = 240;
        }
    }
    return rgb;
  }

  function tcOf(frame) {
    const p = (n) => String(n).padStart(2, '0');
    const sec = Math.floor(frame / o.fps);
    return `${p(Math.floor(sec / 3600))}:${p(Math.floor(sec / 60) % 60)}:${p(sec % 60)}:${p(frame % o.fps)}`;
  }

  const seqDom = {
    name: 'Interview', timebase: String(tpf), frameSizeHorizontal: W, frameSizeVertical: H,
    get videoTracks() { const a = tracks.map((t) => { const cl = t.clips.map((c) => c.dom); cl.numItems = cl.length; return { clips: cl }; }); a.numTracks = a.length; return a; },
    setPlayerPosition(ticks) {
      if (ops.inFlight) { ops.changedWhileRendering = (ops.changedWhileRendering || 0) + 1; }
      player = Math.round(Number(ticks) / tpf); return true;
    },
    getPlayerPosition: () => timeOf(player * tpf)
  };
  const qeSeq = {
    get CTI() { return { timecode: tcOf(player) }; },
    exportFramePNG(tc, path) {
      // What Premiere 26.0.1 does: the QE call throws.
      if (o.exportThrows) { throw new Error('Unknown error exception'); }
      const [h, m, s, fr] = tc.split(':').map(Number), f = ((h * 60 + m) * 60 + s) * o.fps + fr;
      const write = () => {
        writeFileSync(path + (o.doublePng ? '.png.png' : '.png'), encodePng(W, H, render(f), o.pngLevel));
        ops.inFlight--;
      };
      ops.exports++;
      ops.inFlight = (ops.inFlight || 0) + 1;
      ops.maxInFlight = Math.max(ops.maxInFlight || 0, ops.inFlight);
      // asyncExportMs: the call returns at once and the frame is rendered
      // later, from whatever the timeline looks like by then.
      if (o.asyncExportMs) { setTimeout(write, o.asyncExportMs); } else { write(); }
      return true;
    }
  };

  const sandbox = {
    JSON, Math, Number, String, Array, Date, isNaN, isFinite, parseFloat, Object,
    $: {}, Time: TimeImpl, ProjectItemType: { BIN: 'bin' },
    app: { version: '26.0', enableQE() {}, project: { activeSequence: seqDom } },
    qe: { project: { getActiveSequence: () => qeSeq } }
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync('extension/jsx/Captionist.jsx', 'utf8'), sandbox, { filename: 'Captionist.jsx' });

  const call = (fn) => (opts) => {
    const r = JSON.parse(sandbox.$.captionist[fn](JSON.stringify(opts)));
    return r.ok === false ? Promise.reject(new Error(r.error)) : Promise.resolve(r);
  };

  return {
    fps: o.fps, tpf, ops, W, H,
    /** The JSON string a host function returns, as CEP's evalScript would hand it over. */
    raw: (fn, json) => sandbox.$.captionist[fn](json),
    host: {
      popTargets: call('popTargets'), popShow: call('popShow'), popExport: call('popExport'),
      popPlayer: call('popPlayer'), popKeys: call('popKeys'), popClear: call('popClear')
    },
    get playerFrame() { return player; },
    addTrack() { tracks.push({ clips: [] }); return tracks.length - 1; },
    footage(track, startF, endF) { return makeClip(track, { startF, endF, media: '/fake/cam.mp4' }); },
    caption(track, startF, endF, extra) { return makeClip(track, Object.assign({ startF, endF, inSec: o.graphicInPointSec }, extra)); },
    motionAt, render,
    /** Where the caption is on screen at frame f, measured straight from the render. */
    captionBox(f) {
      const on = render(f); let x0 = W, x1 = -1, y0 = H, y1 = -1;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; if (on[i] === 240 && on[i + 1] === 240) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } }
      return x1 < 0 ? null : { w: x1 - x0 + 1, cx: (x0 + x1 + 1) / 2 / W, cy: (y0 + y1 + 1) / 2 / H };
    }
  };
}
