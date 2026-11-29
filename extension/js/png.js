/*
 * Reads the PNG frames Premiere exports, so the panel can measure what was
 * actually rendered instead of trusting what the API says it stored.
 *
 * Only what exportFramePNG writes needs handling: 8-bit RGB or RGBA,
 * non-interlaced. The zlib inflate comes from Node (`zlib.inflateSync` inside
 * CEP), passed in so this file stays testable.
 */
(function (global) {
  'use strict';

  function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }

  /** Paeth predictor, straight from the PNG spec. */
  function paeth(a, b, c) {
    var p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) { return a; }
    return pb <= pc ? b : c;
  }

  /**
   * bytes   - Uint8Array of the whole file
   * inflate - function (Uint8Array) -> Uint8Array
   * returns { width, height, data } with data as RGBA, 4 bytes per pixel
   */
  function decode(bytes, inflate) {
    var sig = [137, 80, 78, 71, 13, 10, 26, 10], i;
    for (i = 0; i < 8; i++) { if (bytes[i] !== sig[i]) { throw new Error('Not a PNG file.'); } }

    var width = 0, height = 0, depth = 0, colour = 0, interlace = 0;
    var parts = [], total = 0, off = 8;
    while (off + 8 <= bytes.length) {
      var len = u32(bytes, off);
      var type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
      var body = bytes.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') {
        width = u32(body, 0); height = u32(body, 4);
        depth = body[8]; colour = body[9]; interlace = body[12];
      } else if (type === 'IDAT') {
        parts.push(body); total += body.length;
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) {
      throw new Error('Unsupported PNG (depth ' + depth + ', colour type ' + colour + ', interlace ' + interlace + ').');
    }

    var packed = new Uint8Array(total), at = 0;
    for (i = 0; i < parts.length; i++) { packed.set(parts[i], at); at += parts[i].length; }
    var raw = inflate(packed);

    var bpp = colour === 6 ? 4 : 3, stride = width * bpp;
    var pixels = new Uint8Array(width * height * 4);
    var prev = new Uint8Array(stride), cur = new Uint8Array(stride);
    var p = 0, y, x, f, a, b, c, v;
    for (y = 0; y < height; y++) {
      f = raw[p++];
      for (x = 0; x < stride; x++) {
        v = raw[p++];
        a = x >= bpp ? cur[x - bpp] : 0;
        b = prev[x];
        c = x >= bpp ? prev[x - bpp] : 0;
        if (f === 1) { v += a; }
        else if (f === 2) { v += b; }
        else if (f === 3) { v += (a + b) >> 1; }
        else if (f === 4) { v += paeth(a, b, c); }
        cur[x] = v & 255;
      }
      for (x = 0; x < width; x++) {
        var o = (y * width + x) * 4, s = x * bpp;
        pixels[o] = cur[s]; pixels[o + 1] = cur[s + 1]; pixels[o + 2] = cur[s + 2];
        pixels[o + 3] = bpp === 4 ? cur[s + 3] : 255;
      }
      var t = prev; prev = cur; cur = t;
    }
    return { width: width, height: height, data: pixels };
  }

  global.Png = { decode: decode };
}(window));
