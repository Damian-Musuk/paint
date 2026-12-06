// Geometry for lining up the picture with a real canvas. Points are [x, y, z] in metres.

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.sqrt(dot(a, a));
const norm = (a) => scale(a, 1 / (len(a) || 1));
export const distance = (a, b) => len(sub(a, b));

// The canvas as a rectangle from its four touched corners (top-left, top-right,
// bottom-right, bottom-left, as seen from the front). Touches are never exact, so the
// sides are averaged and made square. The normal points out of the canvas, toward the painter.
export function rectFromCorners(tl, tr, br, bl) {
  const xAxis = norm(add(sub(tr, tl), sub(br, bl)));
  const up = add(sub(tl, bl), sub(tr, br));
  const yAxis = norm(sub(up, scale(xAxis, dot(up, xAxis))));
  const normal = cross(xAxis, yAxis);
  const width = (distance(tr, tl) + distance(br, bl)) / 2;
  const height = (distance(tl, bl) + distance(tr, br)) / 2;
  const center = scale(add(add(tl, tr), add(br, bl)), 0.25);
  // How far the touches are from a flat rectangle, to warn about a bad touch.
  const corners = [tl, tr, br, bl];
  const expected = [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([sx, sy]) =>
    add(center, add(scale(xAxis, (sx * width) / 2), scale(yAxis, (sy * height) / 2))));
  const error = Math.max(...corners.map((c, i) => distance(c, expected[i])));
  return { center, xAxis, yAxis, normal, width, height, error };
}

// Is a fingertip pressing a flat panel? local: the tip in the panel's own coordinates
// (x right, y up, z out of the front). Returns the press point or null, and keeps
// per-finger state so one push is one press.
export function poke(state, local, w, h, { press = 0.006, release = 0.02, approach = 0.012 } = {}) {
  const inside = Math.abs(local[0]) <= w / 2 && Math.abs(local[1]) <= h / 2;
  if (!inside || local[2] > release || local[2] < -0.05) {
    state.armed = inside && local[2] > approach;
    if (!inside || local[2] > release) state.down = false;
    return null;
  }
  if (local[2] > approach) state.armed = true;
  if (!state.down && state.armed && local[2] <= press) {
    state.down = true;
    state.armed = false;
    return { x: local[0] / w + 0.5, y: 0.5 - local[1] / h }; // 0..1 from the top-left
  }
  return null;
}

// A fingertip held still: true once it has stayed within `radius` for `ms`.
export function makeDwell({ radius = 0.008, ms = 900 } = {}) {
  let anchor = null, since = 0;
  return {
    update(p, now) {
      if (!anchor || distance(p, anchor) > radius) { anchor = p; since = now; return { held: false, progress: 0 }; }
      const progress = Math.min(1, (now - since) / ms);
      return { held: progress >= 1, progress, point: anchor };
    },
    reset() { anchor = null; },
  };
}

// Before a touch counts as the next corner, check it fits the corners so far, so a stray
// hold (a resting hand, a reach for the panel) is ignored. Corners come in the order
// top-left, top-right, bottom-right, bottom-left. Returns '' when it fits, else why not.
export function cornerProblem(corners, p) {
  const i = corners.length;
  if (i === 0) return '';
  const prev = corners[i - 1];
  const d = distance(prev, p);
  if (d < 0.08) return 'That is too close to the last corner.';
  if (d > 1.6) return 'That is too far from the last corner.';
  const step = sub(p, prev);
  if (i === 1) {
    // Top-right: across from top-left, at about the same height.
    if (Math.abs(step[1]) > 0.35 * d) return 'The top-right corner should be level with the top-left one.';
  }
  if (i === 2) {
    // Bottom-right: straight down from top-right, square to the top edge.
    const top = sub(prev, corners[0]);
    const cos = dot(top, step) / (len(top) * d);
    if (Math.abs(cos) > 0.3) return 'The bottom-right corner should be straight down from the top-right one.';
    if (step[1] > -0.5 * d) return 'The bottom-right corner should be below the top-right one.';
  }
  if (i === 3) {
    // Bottom-left: where the other three say it must be.
    const expected = add(corners[0], sub(corners[2], corners[1]));
    const off = distance(expected, p);
    if (off > Math.max(0.05, 0.08 * distance(corners[0], corners[2]))) return `That is ${Math.round(off * 100)} cm from where the bottom-left corner should be.`;
  }
  return '';
}
