import test from 'node:test';
import assert from 'node:assert/strict';
import { rectFromCorners, poke, makeDwell, cornerProblem } from '../public/js/lib/xrmath.js';

const close = (a, b, eps = 1e-3) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test('a 40 x 50 cm canvas on an easel, facing the painter', () => {
  // canvas 1 m ahead (toward -z), centre at 1.2 m high
  const r = rectFromCorners([-0.2, 1.45, -1], [0.2, 1.45, -1], [0.2, 0.95, -1], [-0.2, 0.95, -1]);
  assert.ok(Math.abs(r.width - 0.4) < 1e-6);
  assert.ok(Math.abs(r.height - 0.5) < 1e-6);
  assert.ok(close(r.center, [0, 1.2, -1]));
  assert.ok(close(r.normal, [0, 0, 1]), 'faces back toward the painter');
  assert.ok(r.error < 1e-6);
});

test('slightly off touches on a tilted canvas still give a square rectangle', () => {
  const tilt = 0.2; // easel leans back
  const p = (x, y) => [x, 1.2 + y * Math.cos(tilt), -1 - y * Math.sin(tilt)];
  const r = rectFromCorners(p(-0.2, 0.25), [0.203, 1.2 + 0.25 * Math.cos(tilt), -1.004 - 0.25 * Math.sin(tilt)], p(0.2, -0.25), p(-0.198, -0.25));
  assert.ok(Math.abs(r.width - 0.4) < 0.005);
  assert.ok(Math.abs(r.height - 0.5) < 0.005);
  const dot = r.xAxis[0] * r.yAxis[0] + r.xAxis[1] * r.yAxis[1] + r.xAxis[2] * r.yAxis[2];
  assert.ok(Math.abs(dot) < 1e-9, 'axes are square');
  assert.ok(r.error < 0.01);
});

test('poke: one push is one press, at the right spot', () => {
  const s = {};
  assert.equal(poke(s, [0, 0, 0.05], 0.2, 0.1), null);
  assert.equal(poke(s, [0.05, 0.025, 0.015], 0.2, 0.1), null);
  const hit = poke(s, [0.05, 0.025, 0.004], 0.2, 0.1);
  assert.deepEqual(hit, { x: 0.75, y: 0.25 });
  assert.equal(poke(s, [0.05, 0.025, 0.0], 0.2, 0.1), null, 'still pressed');
  assert.equal(poke(s, [0.05, 0.025, 0.03], 0.2, 0.1), null);
  assert.ok(poke(s, [0.05, 0.025, 0.015], 0.2, 0.1) === null);
  assert.ok(poke(s, [0.05, 0.025, 0.002], 0.2, 0.1), 'second push presses again');
});

test('poke: a finger arriving from behind or the side does not press', () => {
  const s = {};
  assert.equal(poke(s, [0.3, 0, 0.004], 0.2, 0.1), null);
  assert.equal(poke(s, [0.05, 0, 0.004], 0.2, 0.1), null, 'never approached from the front');
});

test('dwell: holding still for 0.9 s captures the point', () => {
  const d = makeDwell();
  assert.equal(d.update([0, 0, 0], 0).held, false);
  assert.equal(d.update([0.002, 0, 0], 500).held, false);
  assert.equal(d.update([0.03, 0, 0], 600).held, false, 'moved: starts again');
  assert.equal(d.update([0.031, 0, 0], 1400).held, false);
  assert.equal(d.update([0.031, 0, 0], 1510).held, true);
});

test('cornerProblem: good corners pass, stray holds are refused', () => {
  // A 40 x 50 cm canvas standing upright 60 cm in front, slightly turned.
  const c = Math.cos(0.3), s = Math.sin(0.3);
  const at = (x, y) => [x * c, 1.2 + y, -0.6 + x * s];
  const tl = at(-0.2, 0.25), tr = at(0.2, 0.25), br = at(0.2, -0.25), bl = at(-0.2, -0.25);
  assert.equal(cornerProblem([], tl), '');
  assert.equal(cornerProblem([tl], tr), '');
  assert.equal(cornerProblem([tl, tr], br), '');
  assert.equal(cornerProblem([tl, tr, br], [bl[0] + 0.02, bl[1], bl[2]]), '');
  // A resting hand near the lap, or a hold beside the last corner.
  assert.match(cornerProblem([tl], [0, 0.8, -0.3]), /level/);
  assert.match(cornerProblem([tl], [tl[0] + 0.03, tl[1], tl[2]]), /too close/);
  assert.match(cornerProblem([tl, tr], [tr[0], tr[1] + 0.3, tr[2]]), /straight down|below/);
  assert.match(cornerProblem([tl, tr, br], [bl[0] + 0.2, bl[1], bl[2]]), /cm from where/);
});
