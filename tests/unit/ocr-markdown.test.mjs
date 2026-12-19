// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A page as Markdown (sdk/ocr/markdown.js) and a long page read in tiles
// (sdk/ocr/tiles.js, the task's reading plan): one line per row in reading
// order, paragraphs, a heading, bullets and tasks, a table, what would be markup
// escaped; tiles that share a band, each line kept once and whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageMarkdown, escapeStart } from '../../sdk/ocr/markdown.js';
import { planTiles, cropRgba, keepsLine, shiftPoints, TILE_SIDE } from '../../sdk/ocr/tiles.js';
import { readingPlan, MAX_SIDE, MAX_TILED_SIDE } from '../../sdk/ocr/impl.js';

/** A line of text whose box starts at (x, y), `h` tall, about 10 px per character. */
const L = (text, x, y, h = 20) => ({ text, box: { xmin: x, ymin: y, xmax: x + 10 * text.length, ymax: y + h } });

test('markdown: one line per row, in reading order, joined boxes of a row', () => {
  const md = pageMarkdown([L('segunda', 10, 40), L('primera', 10, 10), L('fila', 90, 41)]);
  assert.equal(md, 'primera\nsegunda fila');
});

test('markdown: a clearly wider gap starts a paragraph; even spacing (a list on ruled paper) does not', () => {
  const para = pageMarkdown([L('uno', 0, 0), L('dos', 0, 26), L('tres', 0, 52), L('cuatro', 0, 120), L('cinco', 0, 146)]);
  assert.equal(para, 'uno\ndos\ntres\n\ncuatro\ncinco');
  const ruled = Array.from({ length: 8 }, (_, i) => L(`línea ${i}`, 0, i * 48, 23));
  assert.equal(pageMarkdown(ruled), ruled.map(l => l.text).join('\n'));
});

test('markdown: a much taller row is a heading; a page of two rows has none', () => {
  const md = pageMarkdown([L('Carta a los Reyes', 0, 0, 40), L('Queridos Reyes Magos:', 0, 60), L('una bici roja', 0, 86), L('un tren', 0, 112)]);
  assert.equal(md, '## Carta a los Reyes\n\nQueridos Reyes Magos:\nuna bici roja\nun tren');
  assert.equal(pageMarkdown([L('Grande', 0, 0, 40), L('pequeña', 0, 60)]), 'Grande\npequeña');
});

test('markdown: a bullet sign (an icon read as ★, •, a dash) is a list item; ticked and empty boxes are tasks', () => {
  const md = pageMarkdown([L('★ una bici roja', 0, 0), L('• un puzle', 0, 26), L('- unos patines', 0, 52), L('☐ comprar pan', 0, 78), L('☑ llamar', 0, 104), L('o a poner la mesa', 0, 130)]);
  assert.equal(md, '- una bici roja\n- un puzle\n- unos patines\n- [ ] comprar pan\n- [x] llamar\no a poner la mesa');
  // A sign with nothing after it is text.
  assert.equal(pageMarkdown([L('★', 0, 0)]), '★');
});

test('markdown: what would be markup at the start of a line is escaped; numbered lines stay a list', () => {
  assert.equal(escapeStart('# no es un título'), '\\# no es un título');
  assert.equal(escapeStart('> no es una cita'), '\\> no es una cita');
  assert.equal(escapeStart('+ 34 600'), '\\+ 34 600');
  assert.equal(escapeStart('+34 600 000 000'), '+34 600 000 000');
  assert.equal(pageMarkdown([L('1. Comprar pan', 0, 0), L('#hashtag', 0, 26)]), '1. Comprar pan\n\\#hashtag');
});

test('markdown: rows split into the same columns, two or more, are a table; its bars are escaped', () => {
  const md = pageMarkdown([
    L('FACTURA', 0, 0),
    L('Concepto', 0, 30), L('Importe', 300, 30),
    L('Pan', 0, 56), L('1,20 €', 300, 56),
    L('Leche a|b', 0, 82), L('0,95 €', 305, 82),
    L('Gracias', 0, 108),
  ]);
  assert.equal(md, 'FACTURA\n\n| Concepto | Importe |\n| --- | --- |\n| Pan | 1,20 € |\n| Leche a\\|b | 0,95 € |\n\nGracias');
  // One row with two cells is not a table: its words go on one line.
  assert.equal(pageMarkdown([L('Total', 0, 0), L('3,10 €', 300, 0)]), 'Total 3,10 €');
});

test('markdown: an empty page gives an empty string', () => {
  assert.equal(pageMarkdown([]), '');
  assert.equal(pageMarkdown([L('   ', 0, 0)]), '');
  assert.equal(pageMarkdown(null), '');
});

test('tiles: a page that fits is one span; a long one is cut evenly, sharing a band, along its long side', () => {
  assert.deepEqual(planTiles(377, 2700), { axis: 'y', spans: [[0, 2700]], cuts: [] });
  const p = planTiles(1080, 11600);
  assert.equal(p.axis, 'y');
  assert.ok(p.spans.every(([a, b]) => b - a <= TILE_SIDE && b > a), JSON.stringify(p.spans));
  assert.equal(p.spans[0][0], 0);
  assert.equal(p.spans.at(-1)[1], 11600);
  for (let i = 1; i < p.spans.length; i++) {
    assert.ok(p.spans[i - 1][1] - p.spans[i][0] >= 400, 'consecutive tiles share at least the overlap');
    assert.equal(p.cuts[i - 1], (p.spans[i][0] + p.spans[i - 1][1]) / 2);
  }
  assert.equal(planTiles(9000, 600).axis, 'x');
});

test('tiles: a line is kept by one tile only, the one where it is furthest from a cut', () => {
  const p = planTiles(800, 9000);   // [0,4000] [2500,6500] [5000,9000], cuts 3250 and 5750
  assert.deepEqual(p.spans, [[0, 4000], [2500, 6500], [5000, 9000]]);
  const at = (y0, y1) => ({ points: [[0, y0], [100, y0], [100, y1], [0, y1]] });
  const keepers = (y0, y1) => p.spans.map((_, i) => keepsLine(at(y0, y1), p, i));
  assert.deepEqual(keepers(3990, 4030), [false, true, false], 'a line cut by the first tile\'s edge comes from the second');
  assert.deepEqual(keepers(3200, 3240), [true, false, false]);
  assert.deepEqual(keepers(8800, 8840), [false, false, true]);
  assert.deepEqual(shiftPoints([[5, 10]], p, 1), [[5, 2510]]);
});

test('tiles: a crop copies the rectangle of pixels it names', () => {
  const img = { width: 3, height: 3, data: Uint8ClampedArray.from({ length: 36 }, (_, i) => i) };
  const c = cropRgba(img, 1, 1, 2, 2);
  assert.deepEqual([c.width, c.height], [2, 2]);
  assert.deepEqual([...c.data], [16, 17, 18, 19, 20, 21, 22, 23, 28, 29, 30, 31, 32, 33, 34, 35]);
});

test('reading plan: pages up to the detector\'s side in one piece; longer ones in tiles at their own size, within limits', () => {
  assert.deepEqual(readingPlan(377, 2700), { maxSide: MAX_SIDE, tiled: false });
  assert.deepEqual(readingPlan(1080, 11600), { maxSide: 11600, tiled: true });
  assert.deepEqual(readingPlan(1080, 11600, { tiles: false }), { maxSide: MAX_SIDE, tiled: false });
  assert.deepEqual(readingPlan(1080, 11600, { maxSide: 2560 }), { maxSide: 2560, tiled: false }, 'a caller\'s size reads in one piece, as before');
  assert.deepEqual(readingPlan(6000, 6000), { maxSide: MAX_SIDE, tiled: false }, 'a big square gains nothing from strips');
  assert.equal(readingPlan(800, 60000).maxSide, MAX_TILED_SIDE);
  const big = readingPlan(3000, 15000);
  assert.ok(big.tiled && big.maxSide < 15000 && (big.maxSide * big.maxSide * 3000 / 15000) <= 24e6 + 1, JSON.stringify(big));
});

test('estimate: fits without WebGPU (WebAssembly), says what it downloads and what the store still lacks', async () => {
  const { readFileSync } = await import('node:fs');
  const { Ocr } = await import('../../sdk/ocr/index.js');
  const { variantFiles, getModel } = await import('../../sdk/core/registry.js');
  const registry = JSON.parse(readFileSync(new URL('../../registry/tasks.json', import.meta.url), 'utf8'));
  const all = await Ocr.estimate({ registry });
  assert.equal(all.fits, true);
  assert.equal(all.device, 'wasm', 'no WebGPU here: the WebAssembly variant');
  const files = variantFiles(getModel(registry, 'ocr/pp-ocrv6-small'), getModel(registry, 'ocr/pp-ocrv6-small').devices.wasm[0]);
  assert.equal(all.downloadBytes, files.reduce((s, f) => s + f.size, 0));
  assert.equal(all.missingBytes, all.downloadBytes, 'without a store, everything is missing');
  const det = files.find(f => /det/.test(f.url) && /\.onnx$/.test(f.url));
  const some = await Ocr.estimate({ registry, store: { has: async (url) => url === det.url } });
  assert.equal(some.missingBytes, all.downloadBytes - det.size);
  const broken = await Ocr.estimate({ registry, store: { has: async () => { throw new Error('down'); } } });
  assert.equal(broken.missingBytes, all.downloadBytes, 'a store that does not answer counts everything');
});

test('detector budget: the input comes down to it, both sides alike, in multiples of 32', async () => {
  const { detInputSize } = await import('../../sdk/ocr/det.js');
  const cfg = { limitSideLen: 736, maxSideLimit: 4000, multiple: 32 };
  assert.deepEqual(detInputSize(1080, 4000, cfg), { width: 1088, height: 4000 }, 'without a budget, as before');
  const s = detInputSize(1080, 4000, { ...cfg, maxPixels: 2.4e6 });
  assert.ok(s.width * s.height <= 2.4e6 && s.width % 32 === 0 && s.height % 32 === 0, JSON.stringify(s));
  assert.ok(Math.abs(s.width / s.height - 1080 / 4000) < 0.02, 'the shape is kept');
  assert.deepEqual(detInputSize(377, 2700, { ...cfg, maxPixels: 2.4e6 }), detInputSize(377, 2700, cfg), 'a page within the budget is not touched');
  const photo = detInputSize(4000, 3000, { ...cfg, maxPixels: 2.4e6 });
  assert.ok(photo.width * photo.height <= 2.4e6 && photo.width > photo.height, JSON.stringify(photo));
});

test('reading plan with a detector budget (a phone): long pages in shorter tiles, photos in one piece, the letter as before', async () => {
  const { readingPlan, tileLength } = await import('../../sdk/ocr/impl.js');
  const B = { maxDetPixels: 2.4e6 };
  assert.deepEqual(readingPlan(377, 2700, B), { maxSide: MAX_SIDE, tiled: false }, 'the letter fits the budget in one piece');
  const shot = readingPlan(1080, 11600, B);
  assert.ok(shot.tiled && shot.maxSide === 11600 && shot.tile < 4000 && shot.tile === tileLength(1080, 2.4e6), JSON.stringify(shot));
  assert.ok(readingPlan(1080, 3500, B).tiled, 'a long page under 4000 but over budget is cut too');
  assert.deepEqual(readingPlan(1080, 3500), { maxSide: MAX_SIDE, tiled: false }, '…and is not without a budget');
  assert.deepEqual(readingPlan(3024, 4032, B), { maxSide: MAX_SIDE, tiled: false }, 'a camera photo is read in one piece');
  assert.deepEqual(readingPlan(3024, 4032), { maxSide: MAX_SIDE, tiled: false }, '…also without a budget (it was cut in two before)');
  assert.ok(tileLength(1080, 2.4e6) >= 1024 && 1088 * tileLength(1080, 2.4e6) <= 2.4e6 * 1.02, String(tileLength(1080, 2.4e6)));
});
