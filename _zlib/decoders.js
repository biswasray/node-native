"use strict";
// Dependency-free image decoders (Node built-ins only).
//   PNG  : all color types and bit depths, interlaced (Adam7) or not
//   JPEG : baseline, extended-sequential and progressive Huffman (grayscale / YCbCr / RGB)
// Both return { width, height, data } where data is an RGB Uint8Array (alpha is
// composited over black). Anything else throws an error with status 415.
const zlib = require("zlib");

const bad = (msg) => Object.assign(new Error(msg), { status: 415 });

// =========================================================================
// PNG
// =========================================================================
const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
]; // [xStart, yStart, xStep, yStep]

function decodePNG(buf, maxPixels) {
  let pos = 8, ihdr = null, plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const d = pos + 8;
    if (d + len > buf.length) throw bad("Truncated PNG");
    if (type === "IHDR") {
      ihdr = {
        w: buf.readUInt32BE(d), h: buf.readUInt32BE(d + 4),
        depth: buf[d + 8], ctype: buf[d + 9], interlace: buf[d + 12],
      };
    } else if (type === "PLTE") plte = buf.subarray(d, d + len);
    else if (type === "tRNS") trns = buf.subarray(d, d + len);
    else if (type === "IDAT") idat.push(buf.subarray(d, d + len));
    else if (type === "IEND") break;
    pos = d + len + 4; // skip CRC
  }
  if (!ihdr || !idat.length) throw bad("Corrupt PNG");

  const { w, h, depth, ctype, interlace } = ihdr;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!w || !h || w * h > maxPixels) throw bad("Image too large");
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw bad("Unsupported PNG format");
  if (ctype === 3 && !plte) throw bad("PNG palette missing");

  const bitsPP = channels * depth;
  const bpp = Math.max(1, bitsPP >> 3);
  const rowBytes = (pw) => Math.ceil((pw * bitsPP) / 8);

  const passes = (interlace ? ADAM7 : [[0, 0, 1, 1]])
    .map(([x0, y0, dx, dy]) => ({
      x0, y0, dx, dy,
      pw: Math.ceil((w - x0) / dx), ph: Math.ceil((h - y0) / dy),
    }))
    .filter((p) => p.pw > 0 && p.ph > 0);
  const expected = passes.reduce((s, p) => s + (rowBytes(p.pw) + 1) * p.ph, 0);

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch {
    throw bad("Corrupt PNG data");
  }
  if (raw.length < expected) throw bad("Truncated PNG data");

  const mask = (1 << Math.min(depth, 8)) - 1;
  const scale = depth < 8 ? 255 / mask : 1;
  const get = (rs, i) => {
    if (depth === 8) return raw[rs + i];
    if (depth === 16) return (raw[rs + 2 * i] << 8) | raw[rs + 2 * i + 1];
    const bit = i * depth;
    return (raw[rs + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask;
  };
  const to8 = (v) => (depth === 16 ? v >> 8 : depth < 8 ? Math.round(v * scale) : v);

  // colour-key transparency (types 0 and 2)
  let key = null;
  if (trns && ctype === 0 && trns.length >= 2) key = [trns.readUInt16BE(0)];
  if (trns && ctype === 2 && trns.length >= 6)
    key = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];

  const out = new Uint8Array(w * h * 3);
  let off = 0;

  for (const { x0, y0, dx, dy, pw, ph } of passes) {
    const rb = rowBytes(pw);
    for (let y = 0; y < ph; y++) {
      const ft = raw[off];
      const rs = off + 1;          // this row's data
      const ps = rs - rb - 1;      // previous (already unfiltered) row's data
      switch (ft) {
        case 0: break;
        case 1: for (let i = bpp; i < rb; i++) raw[rs + i] = (raw[rs + i] + raw[rs + i - bpp]) & 255; break;
        case 2: if (y) for (let i = 0; i < rb; i++) raw[rs + i] = (raw[rs + i] + raw[ps + i]) & 255; break;
        case 3:
          for (let i = 0; i < rb; i++) {
            const left = i >= bpp ? raw[rs + i - bpp] : 0;
            const up = y ? raw[ps + i] : 0;
            raw[rs + i] = (raw[rs + i] + ((left + up) >> 1)) & 255;
          }
          break;
        case 4:
          for (let i = 0; i < rb; i++) {
            const a = i >= bpp ? raw[rs + i - bpp] : 0;
            const b = y ? raw[ps + i] : 0;
            const c = y && i >= bpp ? raw[ps + i - bpp] : 0;
            const p = a + b - c;
            const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            raw[rs + i] = (raw[rs + i] + pr) & 255;
          }
          break;
        default: throw bad("Corrupt PNG filter");
      }

      const oy = y0 + y * dy;
      for (let x = 0; x < pw; x++) {
        let r, g, b, a = 255;
        if (ctype === 0) {
          const v = get(rs, x);
          r = g = b = to8(v);
          if (key && v === key[0]) a = 0;
        } else if (ctype === 2) {
          const R = get(rs, x * 3), G = get(rs, x * 3 + 1), B = get(rs, x * 3 + 2);
          r = to8(R); g = to8(G); b = to8(B);
          if (key && R === key[0] && G === key[1] && B === key[2]) a = 0;
        } else if (ctype === 3) {
          const idx = get(rs, x);
          r = plte[idx * 3]; g = plte[idx * 3 + 1]; b = plte[idx * 3 + 2];
          if (trns && idx < trns.length) a = trns[idx];
        } else if (ctype === 4) {
          r = g = b = to8(get(rs, x * 2));
          a = to8(get(rs, x * 2 + 1));
        } else {
          r = to8(get(rs, x * 4)); g = to8(get(rs, x * 4 + 1));
          b = to8(get(rs, x * 4 + 2)); a = to8(get(rs, x * 4 + 3));
        }
        if (a < 255) { r = (r * a + 127) / 255 | 0; g = (g * a + 127) / 255 | 0; b = (b * a + 127) / 255 | 0; }
        const o = (oy * w + x0 + x * dx) * 3;
        out[o] = r; out[o + 1] = g; out[o + 2] = b;
      }
      off += rb + 1;
    }
  }
  return { width: w, height: h, data: out };
}

// =========================================================================
// JPEG
// =========================================================================
const ZZ = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48,
  41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22,
  15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55,
  62, 63,
]; // zigzag index -> natural (row*8+col) index

const COS = new Float64Array(64);
for (let u = 0; u < 8; u++)
  for (let x = 0; x < 8; x++)
    COS[u * 8 + x] = ((u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;

const blk = new Float64Array(64);
const tmp = new Float64Array(64);
const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

function idct(co, off, q, out, outOff, stride) {
  let acZero = true;
  for (let i = 0; i < 64; i++) {
    const v = co[off + i] * q[i];
    blk[i] = v;
    if (i && v) acZero = false;
  }
  if (acZero) {
    const v = clamp8(Math.round(blk[0] / 8) + 128);
    for (let y = 0; y < 8; y++) out.fill(v, outOff + y * stride, outOff + y * stride + 8);
    return;
  }
  for (let v = 0; v < 8; v++)
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += COS[u * 8 + x] * blk[v * 8 + u];
      tmp[v * 8 + x] = s;
    }
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += COS[v * 8 + y] * tmp[v * 8 + x];
      out[outOff + y * stride + x] = clamp8(Math.round(s) + 128);
    }
}

function buildHuff(counts, vals) {
  const mincode = new Int32Array(17), maxcode = new Int32Array(18).fill(-1), valptr = new Int32Array(17);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    const n = counts[l - 1];
    valptr[l] = k; mincode[l] = code;
    code += n; k += n;
    maxcode[l] = n ? code - 1 : -1;
    code <<= 1;
  }
  return { mincode, maxcode, valptr, vals };
}

function decodeJPEG(buf, maxPixels) {
  const len = buf.length;
  const u16 = (p) => (buf[p] << 8) | buf[p + 1];
  const qt = {}, dcTabs = {}, acTabs = {};
  let frame = null, progressive = false, restartInterval = 0, adobe = -1;
  let pos = 2;

  // ---- entropy-coded bit reader ----
  let bitBuf = 0, bitCnt = 0, eobrun = 0, SS = 0, SE = 63, AH = 0, AL = 0;
  const readBit = () => {
    if (bitCnt === 0) {
      let b = 0;
      if (pos < len) {
        b = buf[pos];
        if (b === 0xff) {
          if (buf[pos + 1] === 0) pos += 2;
          else b = 0; // hit a marker: feed zeros, don't advance
        } else pos++;
      }
      bitBuf = b; bitCnt = 8;
    }
    bitCnt--;
    return (bitBuf >> bitCnt) & 1;
  };
  const receive = (n) => { let v = 0; while (n--) v = (v << 1) | readBit(); return v; };
  const extend = (v, n) => (v < 1 << (n - 1) ? v - (1 << n) + 1 : v);
  const huff = (t) => {
    if (!t) throw bad("Corrupt JPEG (missing Huffman table)");
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | readBit();
      if (t.maxcode[l] >= 0 && code <= t.maxcode[l]) return t.vals[t.valptr[l] + code - t.mincode[l]];
    }
    return 0;
  };

  // ---- block decoders (write quantised coefficients in natural order) ----
  const decodeBaseline = (c, off) => {
    const co = c.coefs;
    const t = huff(c.dcT);
    c.pred += t === 0 ? 0 : extend(receive(t), t);
    co[off] = c.pred;
    for (let k = 1; k < 64; ) {
      const rs = huff(c.acT), s = rs & 15, r = rs >> 4;
      if (s === 0) { if (r < 15) break; k += 16; continue; }
      k += r;
      if (k > 63) break;
      co[off + ZZ[k]] = extend(receive(s), s);
      k++;
    }
  };
  const decodeDCFirst = (c, off) => {
    const t = huff(c.dcT);
    c.pred += t === 0 ? 0 : extend(receive(t), t);
    c.coefs[off] = c.pred << AL;
  };
  const decodeDCRefine = (c, off) => { if (readBit()) c.coefs[off] |= 1 << AL; };
  const decodeACFirst = (c, off) => {
    if (eobrun > 0) { eobrun--; return; }
    const co = c.coefs;
    for (let k = SS; k <= SE; ) {
      const rs = huff(c.acT), s = rs & 15, r = rs >> 4;
      if (s === 0) {
        if (r < 15) { eobrun = receive(r) + (1 << r) - 1; break; }
        k += 16; continue;
      }
      k += r;
      if (k > 63) break;
      co[off + ZZ[k]] = extend(receive(s), s) * (1 << AL);
      k++;
    }
  };
  const decodeACRefine = (c, off) => {
    const co = c.coefs, p1 = 1 << AL, m1 = -1 << AL;
    let k = SS;
    if (eobrun <= 0) {
      for (; k <= SE; k++) {
        const rs = huff(c.acT);
        let s = rs & 15, r = rs >> 4;
        if (s) s = readBit() ? p1 : m1;
        else if (r !== 15) { eobrun = 1 << r; if (r) eobrun += receive(r); break; }
        do {
          const z = off + ZZ[k];
          if (co[z] !== 0) {
            if (readBit() && (co[z] & p1) === 0) co[z] += co[z] >= 0 ? p1 : m1;
          } else if (--r < 0) break;
          k++;
        } while (k <= SE);
        if (s && k < 64) co[off + ZZ[k]] = s;
      }
    }
    if (eobrun > 0) {
      for (; k <= SE; k++) {
        const z = off + ZZ[k];
        if (co[z] !== 0 && readBit() && (co[z] & p1) === 0) co[z] += co[z] >= 0 ? p1 : m1;
      }
      eobrun--;
    }
  };

  function decodeScan(list, ss, se, ah, al) {
    SS = ss; SE = se; AH = ah; AL = al;
    bitBuf = 0; bitCnt = 0; eobrun = 0;
    for (const c of list) c.pred = 0;
    const single = list.length === 1;
    const total = single ? list[0].bw * list[0].bh : frame.mcusPerLine * frame.mcusPerCol;
    const decode = !progressive ? decodeBaseline
      : ss === 0 ? (ah === 0 ? decodeDCFirst : decodeDCRefine)
      : ah === 0 ? decodeACFirst : decodeACRefine;

    for (let mcu = 0; mcu < total; mcu++) {
      if (restartInterval && mcu > 0 && mcu % restartInterval === 0) {
        bitCnt = 0; eobrun = 0;
        for (const c of list) c.pred = 0;
        while (pos < len - 1) {
          if (buf[pos] === 0xff && buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7) { pos += 2; break; }
          if (buf[pos] === 0xff && buf[pos + 1] !== 0 && buf[pos + 1] !== 0xff) break;
          pos++;
        }
      }
      if (single) {
        const c = list[0];
        decode(c, (((mcu / c.bw) | 0) * c.blocksPerLine + (mcu % c.bw)) * 64);
      } else {
        const mr = (mcu / frame.mcusPerLine) | 0, mc = mcu % frame.mcusPerLine;
        for (const c of list)
          for (let v = 0; v < c.v; v++)
            for (let h = 0; h < c.h; h++)
              decode(c, ((mr * c.v + v) * c.blocksPerLine + mc * c.h + h) * 64);
      }
    }
  }

  // ---- marker parsing ----
  while (pos < len - 1) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    const m = buf[pos + 1];
    if (m === 0xff) { pos++; continue; }
    if (m === 0 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { pos += 2; continue; }
    if (m === 0xd9) break;
    const s = pos + 4, e = pos + 2 + u16(pos + 2);
    if (e > len) break;
    pos = e;

    if (m === 0xdb) { // DQT
      let p = s;
      while (p < e) {
        const pq = buf[p++], t = new Int32Array(64);
        for (let i = 0; i < 64; i++) { t[ZZ[i]] = pq >> 4 ? u16(p) : buf[p]; p += pq >> 4 ? 2 : 1; }
        qt[pq & 15] = t;
      }
    } else if (m === 0xc4) { // DHT
      let p = s;
      while (p < e) {
        const tc = buf[p++], counts = buf.subarray(p, p + 16);
        p += 16;
        const total = counts.reduce((a, b) => a + b, 0);
        const table = buildHuff(counts, buf.subarray(p, p + total));
        p += total;
        (tc >> 4 ? acTabs : dcTabs)[tc & 15] = table;
      }
    } else if (m === 0xdd) restartInterval = u16(s);
    else if (m === 0xee && buf.toString("latin1", s, s + 5) === "Adobe") adobe = buf[s + 11];
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { // SOFn
      if (m > 0xc2) throw bad("Unsupported JPEG (lossless/arithmetic coding)");
      progressive = m === 0xc2;
      if (buf[s] !== 8) throw bad("Unsupported JPEG precision");
      const height = u16(s + 1), width = u16(s + 3), n = buf[s + 5];
      if (!width || !height || width * height > maxPixels) throw bad("Image too large");
      if (n !== 1 && n !== 3) throw bad("Unsupported JPEG (CMYK not supported)");
      const comps = [];
      for (let i = 0; i < n; i++) {
        const hv = buf[s + 7 + i * 3];
        comps.push({ id: buf[s + 6 + i * 3], h: hv >> 4, v: hv & 15, tq: buf[s + 8 + i * 3] });
      }
      if (comps.some((c) => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4)) throw bad("Corrupt JPEG");
      const hmax = Math.max(...comps.map((c) => c.h)), vmax = Math.max(...comps.map((c) => c.v));
      frame = { width, height, comps, hmax, vmax,
        mcusPerLine: Math.ceil(width / (8 * hmax)), mcusPerCol: Math.ceil(height / (8 * vmax)) };
      for (const c of comps) {
        c.blocksPerLine = frame.mcusPerLine * c.h;
        c.blocksPerCol = frame.mcusPerCol * c.v;
        c.bw = Math.ceil(Math.ceil((width * c.h) / hmax) / 8);
        c.bh = Math.ceil(Math.ceil((height * c.v) / vmax) / 8);
        c.coefs = new Int16Array(c.blocksPerLine * c.blocksPerCol * 64);
      }
    } else if (m === 0xda) { // SOS
      if (!frame) throw bad("Corrupt JPEG");
      const ns = buf[s], list = [];
      for (let i = 0; i < ns; i++) {
        const c = frame.comps.find((x) => x.id === buf[s + 1 + 2 * i]);
        if (!c) throw bad("Corrupt JPEG");
        const tt = buf[s + 2 + 2 * i];
        c.dcT = dcTabs[tt >> 4]; c.acT = acTabs[tt & 15];
        list.push(c);
      }
      const p = s + 1 + 2 * ns;
      decodeScan(list, buf[p], buf[p + 1], buf[p + 2] >> 4, buf[p + 2] & 15);
    }
  }
  if (!frame) throw bad("Corrupt JPEG");

  // ---- dequantise + IDCT into per-component planes ----
  for (const c of frame.comps) {
    const q = qt[c.tq];
    if (!q) throw bad("Corrupt JPEG (missing quant table)");
    c.stride = c.blocksPerLine * 8;
    c.plane = new Uint8Array(c.stride * c.blocksPerCol * 8);
    for (let br = 0; br < c.blocksPerCol; br++)
      for (let bc = 0; bc < c.blocksPerLine; bc++)
        idct(c.coefs, (br * c.blocksPerLine + bc) * 64, q, c.plane, br * 8 * c.stride + bc * 8, c.stride);
    c.coefs = null;
  }

  // ---- upsample + colour convert ----
  const { width, height, comps, hmax, vmax } = frame;
  const out = new Uint8Array(width * height * 3);
  const xmap = comps.map((c) => Uint32Array.from({ length: width }, (_, x) => Math.floor((x * c.h) / hmax)));
  const rgbIds = comps.length === 3 && comps[0].id === 82 && comps[1].id === 71 && comps[2].id === 66;
  const isRGB = comps.length === 3 && (adobe === 0 || rgbIds);
  let o = 0;
  for (let y = 0; y < height; y++) {
    const rows = comps.map((c) => Math.floor((y * c.v) / vmax) * c.stride);
    for (let x = 0; x < width; x++) {
      if (comps.length === 1) {
        const v = comps[0].plane[rows[0] + xmap[0][x]];
        out[o++] = v; out[o++] = v; out[o++] = v;
      } else {
        const Y = comps[0].plane[rows[0] + xmap[0][x]];
        const Cb = comps[1].plane[rows[1] + xmap[1][x]];
        const Cr = comps[2].plane[rows[2] + xmap[2][x]];
        if (isRGB) { out[o++] = Y; out[o++] = Cb; out[o++] = Cr; }
        else {
          out[o++] = clamp8(Y + 1.402 * (Cr - 128));
          out[o++] = clamp8(Y - 0.344136 * (Cb - 128) - 0.714136 * (Cr - 128));
          out[o++] = clamp8(Y + 1.772 * (Cb - 128));
        }
      }
    }
  }
  return { width, height, data: out };
}

// =========================================================================
function decodeImage(buf, maxPixels = 40_000_000) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a)
    return decodePNG(buf, maxPixels);
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) return decodeJPEG(buf, maxPixels);
  throw bad("Unsupported image format (PNG and JPEG only)");
}

// Box-filter downscale (averages every source pixel that falls in a target cell).
function resizeBox({ width: w, height: h, data }, tw, th) {
  const out = new Uint8Array(tw * th * 3);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * h) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
      let r = 0, g = 0, b = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0, i = (y * w + x0) * 3; x < x1; x++, i += 3) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
      const n = (y1 - y0) * (x1 - x0), t = (ty * tw + tx) * 3;
      out[t] = Math.round(r / n); out[t + 1] = Math.round(g / n); out[t + 2] = Math.round(b / n);
    }
  }
  return out;
}

module.exports = { decodeImage, resizeBox };