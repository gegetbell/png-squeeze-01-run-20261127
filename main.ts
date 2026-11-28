// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Reads every /input/<id>/image.png, decodes it to RGBA, and writes the same pixels
// back as a PNG in as few bytes as it can. The levers are the ones the format offers:
//   - the colour type: a palette when the image holds at most 256 colours, grey or
//     grey+alpha when every pixel is grey, RGB when every pixel is opaque, RGBA
//     otherwise, and a tRNS key when the only see-through pixels share one value;
//   - the palette order: by count, by luminance, or by first appearance;
//   - the row filter: one fixed filter for every row, or each row its own, picked by
//     the minimum-sum rule, by the fewest distinct byte pairs, or by actually
//     deflating each trial row against the 32 KiB written before it;
//   - the deflate: the winner is re-compressed at level 9 with the default and the
//     filtered strategies, and the smaller stream is kept.
// Every choice is a fixed function of the input bytes: no clock, no randomness, no
// environment, so two runs write the same bytes. Only Node's built-in modules.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const asciiBytes = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function assemble(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG filter 4. */
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Filter one row: `cur` is the row's samples, `prev` the row above (or null),
 * `bpp` the bytes of one pixel, `out` the filtered bytes. `type` 0..4. When
 * `seen` is given, also count the row's signed magnitudes and distinct
 * neighbouring byte pairs, and return them.
 */
function filterOneRow(type, cur, prev, bpp, out, seen = null, stamp = 0) {
  const n = cur.length;
  let sum = 0;
  let pairs = 0;
  let prevByte = -1;
  const tally = (v) => {
    sum += v < 128 ? v : 256 - v;
    if (prevByte >= 0) {
      const pair = (prevByte << 8) | v;
      if (seen[pair] !== stamp) {
        seen[pair] = stamp;
        pairs++;
      }
    }
    prevByte = v;
  };
  if (type === 0) {
    if (seen === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) {
        out[i] = cur[i];
        tally(cur[i]);
      }
    }
    return seen === null ? null : { sum, pairs };
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) {
      const v = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
      out[i] = v;
      if (seen !== null) tally(v & 0xff);
    }
    return seen === null ? null : { sum, pairs };
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) {
      const v = cur[i] - (prev === null ? 0 : prev[i]);
      out[i] = v;
      if (seen !== null) tally(v & 0xff);
    }
    return seen === null ? null : { sum, pairs };
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const v = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
      out[i] = v;
      if (seen !== null) tally(v & 0xff);
    }
    return seen === null ? null : { sum, pairs };
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    const v = cur[i] - paethPredictor(a, b, c);
    out[i] = v;
    if (seen !== null) tally(v & 0xff);
  }
  return seen === null ? null : { sum, pairs };
}

/** Decode a PNG to {width, height, rgba}. Throws on anything it cannot read. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || !header || idatParts.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image analysis

/**
 * What an RGBA image holds: whether every pixel is opaque, whether every pixel is
 * grey, and its colours when there are at most 256 (each {word, rgba, count, first}).
 */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const w = words[i];
      const seen = counts.get(w);
      if (seen === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(w, { word: w, count: 1, first: i });
      } else seen.count++;
    }
  }
  let colours = null;
  if (!tooMany) {
    colours = [...counts.values()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c.word).buffer);
      return { word: c.word, rgba: [b[0], b[1], b[2], b[3]], count: c.count, first: c.first };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one see-through value (grey or RGB) the image could mark with tRNS instead
 * of an alpha channel: every pixel opaque or exactly that value at alpha 0, and no
 * opaque pixel of the same value. Null when there is none.
 */
function seeThroughKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- palette forms

const luminanceOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/** Palette entries in the order a trial writes them: see-through ones first, then by `order`. */
function orderPalette(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return luminanceOf(x) - luminanceOf(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

/** A palette form: {plte, trns, indices} for an ordering. */
function buildPalette(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const indexOf = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let seeThrough = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) seeThrough = i + 1;
  });
  const trns = seeThrough === 0 ? null : Uint8Array.from(entries.slice(0, seeThrough), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = indexOf.get(words[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering

/** Bytes the 32 KiB before a row brute-force trial weighs against. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at (the final deflate's level, so the trials rank as the stream will). */
const BRUTE_LEVEL = 9;

/**
 * Screen one form in a single pass over its rows: the five trial filters are
 * computed once per row and shared by every choice, so a fixed filter, the
 * minimum-sum pick, the fewest-pairs pick and the brute-force pick all come out
 * of the same work. Returns each choice's filtered data with its screened bytes.
 */
function screenForm(form, width, height) {
  const stride = width * form.bpp;
  const size = height * (stride + 1);
  const choices = form.filters;
  const bufs = new Map(choices.map((c) => [c, new Uint8Array(size)]));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const extra = extraChunkBytes(form) + FRAME_BYTES;
  const wantStats = choices.includes('minsum') || choices.includes('pairs');
  const bruteBuf = bufs.get('brute');
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let minType = 0;
    let minCost = Infinity;
    let pairType = 0;
    let pairCost = Infinity;
    let bruteType = 0;
    let bruteCost = Infinity;
    const before = bruteBuf === undefined ? null : bruteBuf.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    for (let t = 0; t < 5; t++) {
      const stats = filterOneRow(t, cur, prev, form.bpp, trial[t].subarray(1), wantStats ? seen : null, wantStats ? ++stamp : 0);
      trial[t][0] = t;
      if (stats !== null) {
        if (choices.includes('minsum') && stats.sum < minCost) {
          minCost = stats.sum;
          minType = t;
        }
        if (choices.includes('pairs') && stats.pairs < pairCost) {
          pairCost = stats.pairs;
          pairType = t;
        }
      }
      if (bruteBuf !== undefined) {
        const cost = deflateSync(trial[t], before === null || before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (cost < bruteCost) {
          bruteCost = cost;
          bruteType = t;
        }
      }
    }
    for (const c of choices) {
      if (typeof c === 'number') {
        const buf = bufs.get(c);
        buf[at] = c;
        buf.set(trial[c].subarray(1), at + 1);
      }
    }
    if (choices.includes('minsum')) bufs.get('minsum').set(trial[minType], at);
    if (choices.includes('pairs')) bufs.get('pairs').set(trial[pairType], at);
    if (bruteBuf !== undefined) bruteBuf.set(trial[bruteType], at);
  }
  return choices.map((c) => {
    const data = bufs.get(c);
    const stream = deflateSync(data, SCREEN);
    return { form, choice: c, data, stream, bytes: stream.length + extra };
  });
}

// ---------------------------------------------------------------- screening

/** The filter choices each form is screened with. */
const PALETTE_FILTERS = Object.freeze([0, 'minsum', 'pairs']);
const CHANNEL_FILTERS = Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']);

/** The forms an image is screened in: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = buildPalette(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : seeThroughKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks add to its file. */
const extraChunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The zlib setting every choice is screened by. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
/** Fixed bytes around the IDAT stream: IHDR, IDAT and IEND chunk frames. */
const FRAME_BYTES = 8 + 25 + 12 + 12;

/**
 * Screen every form and filter choice at SCREEN, and return the two smallest by
 * whole-file bytes (stream plus PLTE/tRNS plus frames), the best first.
 */
function screen(rgba, width, height) {
  const best = [];
  for (const form of formsOf(rgba)) {
    for (const entry of screenForm(form, width, height)) {
      best.push(entry);
      best.sort((a, b) => a.bytes - b.bytes);
      if (best.length > 2) best.pop();
    }
  }
  return best;
}

/** The PNG of a form whose IDAT holds the stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrData(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemble(chunks);
}

/**
 * Encode one image: screen its forms, then re-compress the best with the
 * strongest settings and keep the smallest whole file. Both level 6 and level 9
 * are tried (level 9 is not strictly smaller than level 6 on every stream), each
 * with the default and the filtered strategies. The runner-up is re-compressed
 * too only when its screened size is within one percent of the best, where it
 * could still win.
 */
function encode(rgba, width, height) {
  const shortlist = screen(rgba, width, height);
  const first = shortlist[0];
  const contenders = [first];
  if (shortlist.length > 1 && shortlist[1].bytes <= first.bytes * 1.01) contenders.push(shortlist[1]);
  let bestFile = null;
  for (const { form, data, stream } of contenders) {
    const files = [pngOfForm(width, height, form, stream)];
    for (const level of [6, 9]) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        files.push(pngOfForm(width, height, form, deflateSync(data, { level, memLevel: 9, strategy })));
      }
    }
    for (const file of files) {
      if (bestFile === null || file.length < bestFile.length) bestFile = file;
    }
  }
  return bestFile;
}

// ---------------------------------------------------------------- driver

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
