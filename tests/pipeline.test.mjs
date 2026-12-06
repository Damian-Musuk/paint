import test from 'node:test';
import assert from 'node:assert/strict';
import { makePaintByNumbers } from '../public/js/lib/pipeline.js';
import { lightToDark, move, numberOf } from '../public/js/lib/order.js';

function synthetic(w, h) {
  // Left half red, right half blue, a yellow circle in the middle, plus noise.
  const px = new Uint8ClampedArray(w * h * 4);
  let s = 7; const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32 - 0.5) * 20;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    let c = x < w / 2 ? [200, 40, 40] : [40, 60, 180];
    if ((x - w / 2) ** 2 + (y - h / 2) ** 2 < (h / 4) ** 2) c = [240, 210, 40];
    px[i] = c[0] + rnd(); px[i + 1] = c[1] + rnd(); px[i + 2] = c[2] + rnd(); px[i + 3] = 255;
  }
  return px;
}

test('finds the three colour areas as clean regions', () => {
  const w = 120, h = 80;
  const r = makePaintByNumbers(synthetic(w, h), w, h, 3);
  assert.equal(r.palette.length, 3);
  // red left, blue right, yellow circle split into two halves? No: circle is one region.
  assert.equal(r.regions.length, 3);
  assert.ok(r.edges.length > 0);
  for (const reg of r.regions) assert.ok(reg.radius >= 5, 'number has room');
});

test('asking for more colours than exist still gives clean regions', () => {
  const w = 120, h = 80;
  const r = makePaintByNumbers(synthetic(w, h), w, h, 12);
  const tiny = r.regions.filter((g) => g.size < 24);
  assert.equal(tiny.length, 0);
});

test('colour order helpers', () => {
  const pal = [[0, 0, 0], [255, 255, 255], [128, 128, 128]];
  assert.deepEqual(lightToDark(pal), [1, 2, 0]);
  assert.deepEqual(move([0, 1, 2, 3], 0, 2), [1, 2, 0, 3]);
  assert.deepEqual(numberOf([2, 0, 1]), [2, 3, 1]);
});

test('a fixed kit palette keeps every colour and its number, even unused ones', () => {
  const w = 120, h = 80;
  const kit = [[40, 60, 180], [10, 10, 10], [200, 40, 40], [240, 210, 40]];
  const r = makePaintByNumbers(synthetic(w, h), w, h, 99, { palette: kit });
  assert.deepEqual(r.palette, kit);
  assert.equal(r.area[1], 0, 'black is in the key but not the picture');
  // left half is red, so it gets kit number 3 (index 2)
  assert.equal(r.labels[10 * w + 5], 2);
  assert.equal(r.labels[10 * w + w - 5], 0);
});
