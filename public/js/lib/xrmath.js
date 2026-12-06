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

// ---------- the hand palette ----------

// The circle through three points touched round the edge of a round palette: its
// centre, radius and the normal of its plane. null when the points are nearly in a line.
export function circleFrom3(a, b, c) {
  const ab = sub(b, a), ac = sub(c, a);
  const n = cross(ab, ac);
  const n2 = dot(n, n);
  if (n2 < 1e-10 || Math.sqrt(n2) < 0.05 * len(ab) * len(ac)) return null; // too close to a line
  // circumcentre: a + (|ac|² (n × ab) + |ab|² (ac × n)) / (2|n|²)
  const t = add(scale(cross(n, ab), dot(ac, ac)), scale(cross(ac, n), dot(ab, ab)));
  const center = add(a, scale(t, 1 / (2 * n2)));
  return { center, radius: distance(center, a), normal: norm(n) };
}

// Checks a touch on the palette's edge before it counts. Returns '' or why not.
export function rimProblem(touches, p) {
  if (touches.some((q) => distance(q, p) < 0.04)) return 'That is too close to a point you already touched. Move round the edge.';
  if (touches.some((q) => distance(q, p) > 0.7)) return 'That is too far from the other points to be the same palette.';
  if (touches.length === 2) {
    const c = circleFrom3(touches[0], touches[1], p);
    if (!c) return 'Those points are almost in a line. Touch a point further round the edge.';
    if (c.radius < 0.05) return 'That palette would be smaller than 10 cm across. Touch the outer edge.';
    if (c.radius > 0.25) return `That palette would be ${Math.round(c.radius * 200)} cm across. Touch the outer edge, with the points spread round it.`;
  }
  return '';
}

// Two directions in a plane: y as close as possible to `upHint`, x to its right
// (x × y = normal). null when upHint is along the normal.
export function planeBasis(normal, upHint) {
  const n = norm(normal);
  const yRaw = sub(upHint, scale(n, dot(upHint, n)));
  if (len(yRaw) < 1e-4) return null;
  const y = norm(yRaw);
  return { x: cross(y, n), y, normal: n };
}

export const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

// Angles of the numbered chips round the ring (0 = right, π/2 = top), counting
// clockwise from the chosen one at the top. spin turns the whole ring (for animation).
export function chipAngles(k, selPos, spin = 0) {
  const step = (Math.PI * 2) / k;
  return Array.from({ length: k }, (_, i) => Math.PI / 2 - (i - selPos) * step - spin);
}

// Which chip a point in the ring's plane (x, y from its centre) is on, or -1.
export function chipAt(x, y, angles, ringR, chipR) {
  let best = -1, bestD = chipR * 1.15;
  angles.forEach((a, i) => {
    const d = Math.hypot(x - Math.cos(a) * ringR, y - Math.sin(a) * ringR);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

// Size of the chips for k colours round a ring of radius ringR, with a gap between.
export const chipRadius = (k, ringR) => Math.min(0.02, ((Math.PI * ringR) / k) * 0.8);

// How far to move toward a target in one frame, for smooth following: tau in ms.
export const follow = (dt, tau) => 1 - Math.exp(-Math.max(0, dt) / tau);
