import { test } from 'node:test';
import assert from 'node:assert/strict';
import { squareToQuad, mapPoint, warp, makeFromCanvas, areaAt, analyseCanvas, paintCanvas } from '../public/js/lib/canvasimport.js';

test('squareToQuad maps the unit square onto the four corners', () => {
  const q = [[10, 20], [200, 5], [220, 300], [0, 280]];
  const H = squareToQuad(q);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => {
    const [x, y] = mapPoint(H, u, v);
    assert.ok(Math.abs(x - q[i][0]) < 1e-6 && Math.abs(y - q[i][1]) < 1e-6);
  });
});

// A 4 x 5 grid printed with thin dark lines and a small "digit" in each cell, and a colour
// scheme of the same grid that is a little shifted and scaled, as two photos would be.
const W = 200, H = 250, COLS = 4, ROWS = 5;
const PALETTE = [[220, 60, 50], [40, 90, 200], [240, 220, 60]];
const cellColour = (cx, cy) => (cx * 7 + cy * 3) % 3;
function grid() {
  const canvas = new Uint8ClampedArray(W * H * 4), scheme = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const line = x % 50 < 2 || y % 50 < 2 || x === W - 1 || y === H - 1;
      const digit = x % 50 >= 24 && x % 50 < 27 && y % 50 >= 22 && y % 50 < 28;
      const v = line || digit ? 40 : 235;
      canvas.set([v, v, v + 5, 255], o);
      const sx = Math.round((x - W / 2) / 0.97 + W / 2 - 3), sy = Math.round((y - H / 2) / 0.97 + H / 2 + 2);
      const cx = Math.min(COLS - 1, Math.max(0, Math.floor(sx / 50))), cy = Math.min(ROWS - 1, Math.max(0, Math.floor(sy / 50)));
      scheme.set([...PALETTE[cellColour(cx, cy)], 255], o);
    }
  }
  return { canvas, scheme };
}

test('every printed area gets its colour from the scheme, despite a small misfit', () => {
  const { canvas, scheme } = grid();
  const r = makeFromCanvas(canvas, scheme, W, H, PALETTE);
  assert.equal(r.areas, COLS * ROWS);
  assert.equal(r.regions.length, COLS * ROWS);
  for (let cy = 0; cy < ROWS; cy++) {
    for (let cx = 0; cx < COLS; cx++) {
      const x = cx * 50 + 12, y = cy * 50 + 12;
      assert.equal(r.labels[y * W + x], cellColour(cx, cy), `cell ${cx},${cy}`);
    }
  }
  // Lines and digits belong to an area too.
  assert.ok(r.labels.every((l) => l < PALETTE.length));
});

test('a fix sets the number of the area tapped, even on its line', () => {
  const { canvas, scheme } = grid();
  const an = analyseCanvas(canvas, scheme, W, H, PALETTE);
  const u = (50 + 1) / W, v = 75 / H; // on the line left of cell (1, 1)
  assert.ok(areaAt(an, u, v) >= 0);
  const before = paintCanvas(an);
  const want = (before.labels[75 * W + 75] + 1) % 3;
  const after = paintCanvas(an, [[(75 + 0.5) / W, 75.5 / H, want]]);
  assert.equal(after.labels[75 * W + 75], want);
  assert.equal(after.labels[12 * W + 12], before.labels[12 * W + 12]);
});

test('warp straightens a tilted photo of the canvas', () => {
  const { canvas } = grid();
  // Put the grid into a bigger photo at an offset, then warp it back out.
  const PW = 260, PH = 300, ox = 30, oy = 20;
  const photo = new Uint8ClampedArray(PW * PH * 4).fill(90);
  for (let y = 0; y < H; y++) photo.set(canvas.subarray(y * W * 4, (y + 1) * W * 4), ((y + oy) * PW + ox) * 4);
  const out = warp(photo, PW, PH, [[ox, oy], [ox + W, oy], [ox + W, oy + H], [ox, oy + H]], W, H);
  let diff = 0;
  for (let i = 0; i < out.length; i += 4) diff += Math.abs(out[i] - canvas[i]);
  assert.ok(diff / (W * H) < 20, `mean difference ${diff / (W * H)}`);
});
