import test from 'node:test';
import assert from 'node:assert/strict';
import { circleFrom3, rimProblem, planeBasis, chipAngles, chipAt, chipRadius, wrapAngle } from '../public/js/lib/xrmath.js';

const close = (a, b, eps = 1e-6) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test('a tilted 26 cm plate from three rim touches', () => {
  const tilt = 0.6, R = 0.13, c = [0.1, 1.0, -0.35];
  // plate tipped toward the painter: its plane spanned by x and (0, cos, sin)
  const at = (a) => [c[0] + R * Math.cos(a), c[1] + R * Math.sin(a) * Math.cos(tilt), c[2] + R * Math.sin(a) * Math.sin(tilt)];
  const fit = circleFrom3(at(0.3), at(2.1), at(4.4));
  assert.ok(close(fit.center, c));
  assert.ok(Math.abs(fit.radius - R) < 1e-9);
  const n = [0, -Math.sin(tilt), Math.cos(tilt)];
  assert.ok(close(fit.normal, n) || close(fit.normal, n.map((v) => -v)));
});

test('points in a line make no circle, and stray rim touches are refused', () => {
  assert.equal(circleFrom3([0, 0, 0], [0.1, 0, 0], [0.2, 0, 0]), null);
  assert.match(rimProblem([[0, 1, 0]], [0.02, 1, 0]), /too close/);
  assert.match(rimProblem([[0, 1, 0]], [0.9, 1, 0]), /too far/);
  assert.match(rimProblem([[0, 1, 0], [0.1, 1, 0]], [0.2, 1.001, 0]), /line/);
  assert.match(rimProblem([[0, 1, 0], [0.06, 1, 0]], [0.03, 1.04, 0]), /smaller/);
  assert.equal(rimProblem([[0.12, 1, 0], [0, 1.12, 0]], [-0.12, 1, 0]), '');
  assert.match(rimProblem([[0.3, 1, 0], [0, 1.3, 0]], [-0.3, 1, 0]), /60 cm across/);
});

test('the ring\'s top leans toward up, whatever the tilt', () => {
  const b = planeBasis([0, 0.5, 0.866], [0, 1, 0]);
  assert.ok(b.y[1] > 0.8 && b.y[2] < 0, 'top of a tilted plate is up and away');
  assert.ok(close(b.x, [1, 0, 0]));
  assert.equal(planeBasis([0, 1, 0], [0, 1, 0]), null);
});

test('the chosen chip sits at the top and taps find the right chip', () => {
  const k = 18, R = 0.15, cr = chipRadius(k, R);
  assert.ok(cr > 0.015 && cr <= 0.02);
  const a = chipAngles(k, 5);
  assert.ok(Math.abs(wrapAngle(a[5] - Math.PI / 2)) < 1e-9);
  assert.ok(Math.cos(a[6]) > 0, 'the next number is clockwise, to the right');
  assert.equal(chipAt(Math.cos(a[9]) * R + 0.005, Math.sin(a[9]) * R, a, R, cr), 9);
  assert.equal(chipAt(0, 0, a, R, cr), -1);
});
