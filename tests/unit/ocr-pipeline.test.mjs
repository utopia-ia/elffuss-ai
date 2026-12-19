// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The OCR of one page and the task implementation, with stand-in sessions
// (no model, no browser): detection boxes → strips → recogniser → text in
// reading order, boxes scaled back to a larger original, low scores dropped,
// a recogniser whose classes do not fit the dictionary refused, and the task's
// load and run with its test hooks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ocrPage, ocrTiles } from '../../sdk/ocr/pipeline.js';
import { ctcVocabulary } from '../../sdk/ocr/dict.js';

const CHARS = [...'abcdefghijklmnopqrstuvwxyzáéíóúñ¿?!.,', ...Array.from({ length: 80 }, (_, i) => String.fromCharCode(0x4e00 + i))];
const VOCAB = ctcVocabulary(CHARS);
const DET_YML = 'PostProcess:\n  name: DBPostProcess\n  thresh: 0.2\n  box_thresh: 0.45\n  max_candidates: 1000\n  unclip_ratio: 1.4\nPreProcess:\n  transform_ops:\n  - DecodeImage:\n      img_mode: BGR\n';
const REC_YML = `PreProcess:\n  transform_ops:\n  - RecResizeImg:\n      image_shape:\n      - 3\n      - 48\n      - 320\nPostProcess:\n  name: CTCLabelDecode\n  character_dict:\n${CHARS.map(c => `  - '${c.replace(/'/g, "''")}'`).join('\n')}\n`;

class Tensor {
  constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
}

/** A detector that finds text where the image is dark (it reads the B plane of its input). */
function fakeDet() {
  return {
    inputNames: ['x'], outputNames: ['maps'],
    async run(feeds) {
      const x = feeds.x;
      const [, c, h, w] = x.dims;
      if (c !== 3 || h < 32 || w < 32) throw new Error('impossible input shape');
      const map = new Float32Array(h * w);
      // Dark pixels give a negative normalised value.
      for (let i = 0; i < h * w; i++) map[i] = x.data[i] < -1 ? 0.95 : 0.01;
      return { maps: new Tensor('float32', map, [1, 1, h, w]) };
    },
  };
}

/** A recogniser that writes a word chosen by the strip's width, or a wrong number of classes. */
function fakeRec({ classes = VOCAB.length, weak = false } = {}) {
  return {
    inputNames: ['x'], outputNames: ['softmax'],
    outputMetadata: [{ shape: ['b', 't', classes] }],
    calls: 0,
    async run(feeds) {
      this.calls++;
      const [B, , , W] = feeds.x.dims;
      const T = W / 8;
      const out = new Float32Array(B * T * classes);
      for (let b = 0; b < B; b++) {
        // Measure the strip's own width: columns that are not padding.
        let used = 0;
        for (let x = 0; x < W; x++) if (feeds.x.data[b * 3 * 48 * W + 24 * W + x] !== 0) used = x + 1;
        const word = used > 200 ? 'hola mundo' : 'sí';
        const seq = [...word].flatMap(ch => [ch === ' ' ? VOCAB.length - 1 : VOCAB.indexOf(ch), 0]);
        for (let t = 0; t < T; t++) {
          const cls = seq[t] ?? 0;
          const p = weak && cls ? 0.3 : 0.97;
          const o = (b * T + t) * classes;
          out.fill((1 - p) / (classes - 1), o, o + classes);
          out[o + cls] = p;
        }
      }
      return { softmax: new Tensor('float32', out, [B, T, classes]) };
    },
  };
}

/** A white page with two dark bars: a long one on top, a short one below. */
function page(width = 800, height = 400) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const bar = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3); };
  bar(40, 60, 560, 100);
  bar(40, 220, 140, 260);
  return { width, height, data };
}

const models = rec => ({ det: fakeDet(), rec, Tensor, cfg: { det: { thresh: 0.2, boxThresh: 0.45, maxCandidates: 1000, unclipRatio: 1.4, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], scale: 1 / 255, bgr: true, limitSideLen: 736, maxSideLimit: 4000, multiple: 32, minSize: 3 }, rec: { height: 48, width: 320, maxWidth: 3200, bgr: true } }, vocab: VOCAB });

/** A tall white page with dark bars at the given rows (long ones read «hola mundo», short ones «sí»). */
function tallPage(width, height, bars) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x0, y0, x1, y1] of bars) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { width, height, data };
}
// Tiles of 800 × 9000: [0,4000] [2500,6500] [5000,9000], cut at 3250 and 5750. The third bar crosses the first
// tile's bottom edge; the second sits in the band the first two tiles share.
const TALL_BARS = [[40, 60, 560, 100], [40, 3200, 140, 3240], [40, 3985, 560, 4025], [40, 8800, 140, 8840]];

test('one page: two boxes, read one strip per run, in reading order', async () => {
  const rec = fakeRec();
  const r = await ocrPage(models(rec), page());
  assert.equal(r.text, 'hola mundo\nsí');
  assert.equal(rec.calls, 2, 'one recogniser run per strip by default');
  assert.equal(r.lines.length, 2);
  const [a, b] = r.lines;
  assert.ok(a.box.xmin <= 40 && a.box.xmax >= 559 && a.box.ymin <= 60 && a.box.ymax >= 99, JSON.stringify(a.box));
  assert.ok(b.box.ymin > a.box.ymax);
  assert.equal(a.polygon.length, 4);
  assert.ok(a.score > 0.9 && a.score <= 1);
});

test('boxes scaled back to a larger original; batches of several strips give the same text', async () => {
  const one = await ocrPage(models(fakeRec()), page());
  const big = await ocrPage(models(fakeRec()), page(), { scale: 2.5 });
  assert.deepEqual(big.lines.map(l => l.text), one.lines.map(l => l.text), 'same lines, same order');
  big.lines.forEach((l, i) => {
    for (const k of ['xmin', 'ymin', 'xmax', 'ymax']) assert.ok(Math.abs(l.box[k] - one.lines[i].box[k] * 2.5) <= 2.5, `${k}: ${l.box[k]} vs ${one.lines[i].box[k]} × 2.5`);
  });
  const rec = fakeRec();
  const batched = await ocrPage(models(rec), page(), { maxBatch: 6 });
  assert.equal(batched.text, one.text);
  assert.equal(rec.calls, 1);
});

test('lines below the minimum score are dropped; a blank page has no text', async () => {
  const weak = await ocrPage(models(fakeRec({ weak: true })), page());
  assert.deepEqual([weak.text, weak.lines.length], ['', 0]);
  assert.equal((await ocrPage(models(fakeRec({ weak: true })), page(), { minScore: 0 })).lines.length, 2);
  const blank = { width: 300, height: 200, data: new Uint8ClampedArray(300 * 200 * 4).fill(255) };
  assert.deepEqual(await ocrPage(models(fakeRec()), blank), { lines: [], text: '', orientation: 0, meanScore: 0 });
});

test('turning a page: pixels go where a clockwise turn puts them, and points come back', async () => {
  const { rotateRgba, unturn } = await import('../../sdk/ocr/pipeline.js');
  // A 3 × 2 image whose pixel (x, y) holds the value 10·y + x in its red channel.
  const W = 3, H = 2;
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) img.data[(y * W + x) * 4] = 10 * y + x;
  const at = (im, x, y) => im.data[(y * im.width + x) * 4];
  const r90 = rotateRgba(img, 90), r180 = rotateRgba(img, 180), r270 = rotateRgba(img, 270);
  assert.deepEqual([r90.width, r90.height, r180.width, r180.height, r270.width, r270.height], [2, 3, 3, 2, 2, 3]);
  assert.equal(at(r90, H - 1, 0), at(img, 0, 0), '90: the top-left corner goes to the top right');
  assert.equal(at(r180, W - 1, H - 1), at(img, 0, 0), '180: to the bottom right');
  assert.equal(at(r270, 0, W - 1), at(img, 0, 0), '270: to the bottom left');
  // Every pixel centre of a turned image maps back to the centre of the pixel it came from.
  for (const [deg, r] of [[90, r90], [180, r180], [270, r270]]) {
    for (let y = 0; y < r.height; y++) for (let x = 0; x < r.width; x++) {
      const [ox, oy] = unturn([x + 0.5, y + 0.5], deg, W, H);
      assert.equal(at(img, Math.floor(ox), Math.floor(oy)), at(r, x, y), `${deg}: (${x}, ${y})`);
    }
  }
  assert.deepEqual(unturn([4, 5], 0, W, H), [4, 5]);
});

test('a long page in tiles: every line once, whole, in reading order, in the page\'s pixels', async () => {
  const rec = fakeRec();
  const p = tallPage(800, 9000, TALL_BARS);
  const r = await ocrTiles(models(rec), p);
  assert.equal(r.tiles, 3);
  assert.equal(r.text, 'hola mundo\nsí\nhola mundo\nsí');
  assert.equal(r.orientation, 0);
  const ys = r.lines.map(l => Math.round((l.box.ymin + l.box.ymax) / 2));
  for (const [i, [, y0, , y1]] of TALL_BARS.entries()) assert.ok(Math.abs(ys[i] - (y0 + y1) / 2) <= 4, `line ${i} at ${ys[i]}, its bar at ${(y0 + y1) / 2}`);
  // The bar cut by the first tile is read from the second, whole: as wide as the other long bar.
  const w = l => l.box.xmax - l.box.xmin;
  assert.ok(Math.abs(w(r.lines[2]) - w(r.lines[0])) <= 2, `${w(r.lines[2])} vs ${w(r.lines[0])}`);
  // Read in one piece, shrunk to 4000, the same page loses the short bars' height (the comparison the tiles avoid).
  const one = await ocrTiles(models(fakeRec()), tallPage(800, 3000, [[40, 60, 560, 100]]));
  assert.equal(one.tiles, 1);
  assert.equal(one.text, 'hola mundo');
});

test('which orientations a first reading asks for', async () => {
  const { readingStats, orientationsToTry, LOW_SCORE } = await import('../../sdk/ocr/pipeline.js');
  const strip = (w, h, score, text = 'palabra') => ({ text, score, points: [[0, 0], [w, 0], [w, h], [0, h]] });
  assert.deepEqual(orientationsToTry(readingStats([])), [], 'nothing found: nothing to turn');
  assert.deepEqual(orientationsToTry(readingStats([strip(200, 30, 0.98), strip(150, 30, 0.95)])), [], 'lying boxes that read well');
  assert.deepEqual(orientationsToTry(readingStats([strip(30, 200, 0.97), strip(30, 150, 0.96), strip(200, 30, 0.9)])), [90, 270], 'most boxes upright: a quarter turn either way');
  assert.deepEqual(orientationsToTry(readingStats([strip(200, 30, LOW_SCORE - 0.2), strip(150, 30, 0.5)])), [180], 'lying boxes that read badly: upside down');
  const st = readingStats([strip(10, 10, 1, 'ab'), strip(10, 10, 0.5, 'abcd')]);
  assert.ok(Math.abs(st.meanScore - (2 * 1 + 4 * 0.5) / 6) < 1e-9, 'the mean score is weighted by characters');
});

test('a recogniser whose classes do not fit the dictionary is refused', async () => {
  await assert.rejects(ocrPage(models(fakeRec({ classes: VOCAB.length + 1 })), page()), e => e.code === 'model-mismatch');
});

// ── the task implementation, with a stand-in ONNX Runtime ───────────────────

globalThis.ImageData ??= class ImageData {
  constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

function fakeContext({ classes = VOCAB.length, failCreate = false, test: hooks = null } = {}) {
  const det = fakeDet(), rec = fakeRec({ classes });
  const ort = {
    Tensor,
    env: { versions: { web: '1.30.0', common: '1.30.0' } },
    InferenceSession: {
      async create(bytes) {
        const tag = bytes[0];
        if (failCreate || bytes.length !== 1 || (tag !== 1 && tag !== 2)) throw new Error('not a model');
        return tag === 1 ? det : rec;
      },
    },
  };
  const files = { 'det:inference.onnx': new Uint8Array([1]), 'rec:inference.onnx': new Uint8Array([2]), 'det:inference.yml': DET_YML, 'rec:inference.yml': REC_YML };
  const reports = [];
  return {
    ctx: {
      device: 'wasm', test: hooks,
      ort: async () => ort,
      bytes: async ref => files[ref].buffer,
      text: async ref => files[ref],
      report: s => reports.push(s),
    },
    reports, det, rec,
  };
}

test('task: load reads both models and both settings files; run gives text, lines, size and backend', async () => {
  const impl = await import('../../sdk/ocr/impl.js');
  assert.equal(impl.task, 'ocr');
  const { ctx, reports } = fakeContext();
  const state = await impl.load(ctx);
  const p = page();
  const out = await impl.run(state, new ImageData(p.data, p.width, p.height), {}, ctx);
  assert.deepEqual(out.transfer, []);
  assert.equal(out.value.text, 'hola mundo\nsí');
  assert.deepEqual([out.value.width, out.value.height, out.value.device], [800, 400, 'wasm']);
  assert.ok(reports.includes('running') && reports.includes('done') && reports.includes('loading'));
  await impl.dispose(state);
});

test('task: a page longer than 4000 is read in tiles at its own size; the result has its Markdown', async () => {
  const impl = await import('../../sdk/ocr/impl.js');
  const { ctx } = fakeContext();
  const state = await impl.load(ctx);
  const p = tallPage(800, 9000, TALL_BARS);
  const out = await impl.run(state, new ImageData(p.data, p.width, p.height), {}, ctx);
  assert.equal(out.value.tiles, 3);
  assert.equal(out.value.text, 'hola mundo\nsí\nhola mundo\nsí');
  assert.deepEqual([out.value.width, out.value.height], [800, 9000]);
  assert.equal(typeof out.value.markdown, 'string');
  assert.ok(out.value.markdown.includes('hola mundo') && out.value.markdown.includes('sí'), out.value.markdown);
  const small = page();
  const one = await impl.run(state, new ImageData(small.data, small.width, small.height), {}, ctx);
  assert.equal(one.value.tiles, 1);
  assert.equal(one.value.markdown, 'hola mundo\nsí');
  await impl.dispose(state);
});

test('task: with a detector budget, no detector input is over it, and the long page is still read whole', async () => {
  const impl = await import('../../sdk/ocr/impl.js');
  const { ctx, det } = fakeContext();
  const sizes = [];
  const run0 = det.run.bind(det);
  det.run = async (feeds) => { const [, , h, w] = feeds.x.dims; sizes.push(w * h); return run0(feeds); };
  const state = await impl.load(ctx);
  const p = tallPage(800, 9000, TALL_BARS);
  const out = await impl.run(state, new ImageData(p.data, p.width, p.height), { maxDetPixels: 1.5e6 }, ctx);
  assert.equal(out.value.text, 'hola mundo\nsí\nhola mundo\nsí');
  assert.ok(out.value.tiles > 3, `more, shorter tiles (${out.value.tiles})`);
  assert.ok(sizes.length > 0 && sizes.every((n) => n <= 1.5e6), JSON.stringify(sizes));
  sizes.length = 0;
  const wide = page(3200, 2400);
  const one = await impl.run(state, new ImageData(wide.data, wide.width, wide.height), { maxDetPixels: 1.5e6 }, ctx);
  assert.equal(one.value.tiles, 1, 'a page of ordinary shape in one piece');
  assert.ok(sizes.every((n) => n <= 1.5e6), JSON.stringify(sizes));
  await impl.dispose(state);
});

test('task: a recogniser that does not fit, a failed load, a failed run, a bad option', async () => {
  const impl = await import('../../sdk/ocr/impl.js');
  await assert.rejects(impl.load(fakeContext({ classes: 7 }).ctx), e => e.code === 'model-mismatch');
  await assert.rejects(impl.load(fakeContext({ test: { failLoad: true } }).ctx), /not a model/);
  const { ctx } = fakeContext();
  const state = await impl.load(ctx);
  const p = page();
  await assert.rejects(impl.run(state, new ImageData(p.data, p.width, p.height), { test: { failRun: true } }, ctx), /impossible input shape/);
  await assert.rejects(impl.run(state, new ImageData(p.data, p.width, p.height), { minScore: 2 }, ctx), e => e.code === 'run-failed');
  await assert.rejects(impl.run(state, 'not an image', {}, ctx), e => e.code === 'unsupported-format');
});
