// Build a paint-by-numbers result from a kit's own printed canvas, so the areas match the
// lines on the real canvas exactly:
//   1. straighten the canvas photo from its four corners (perspective warp),
//   2. find the printed lines (pixels clearly darker than the canvas around them),
//   3. every enclosed area between lines is one area to paint,
//   4. colour each area from the kit's colour scheme picture, nudged into line first,
//   5. hand the lines and printed digits to the nearest area.
import { rgbToLab, deltaE2000 } from './color.js';
import { toLab, assign } from './quantize.js';
import { labelPoints } from './regions.js';
import { edgeSegments } from './pipeline.js';

// Homography that maps the unit square (0,0),(1,0),(1,1),(0,1) to the quad p[0..3].
// Returns [a,b,c,d,e,f,g,h] for x' = (a u + b v + c)/(g u + h v + 1), y' likewise with d,e,f.
export function squareToQuad(p) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = p;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let g = 0, h = 0;
  if (Math.abs(dx3) > 1e-12 || Math.abs(dy3) > 1e-12) {
    const den = dx1 * dy2 - dx2 * dy1;
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
  }
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

export function mapPoint(H, u, v) {
  const [a, b, c, d, e, f, g, h] = H;
  const z = g * u + h * v + 1;
  return [(a * u + b * v + c) / z, (d * u + e * v + f) / z];
}

// Straighten: corners are [x,y] pixel positions (TL, TR, BR, BL) in the source.
export function warp(src, sw, sh, corners, w, h) {
  const H = squareToQuad(corners);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let [sx, sy] = mapPoint(H, (x + 0.5) / w, (y + 0.5) / h);
      sx = Math.min(sw - 1.001, Math.max(0, sx - 0.5)); sy = Math.min(sh - 1.001, Math.max(0, sy - 0.5));
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        out[o + c] = (src[i00 + c] * (1 - fx) + src[i10 + c] * fx) * (1 - fy) + (src[i01 + c] * (1 - fx) + src[i11 + c] * fx) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

// Box blur with a summed-area table.
function boxBlur(v, w, h, r) {
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += v[y * w + x]; sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row; }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const s = sat[y1 * (w + 1) + x1] - sat[y0 * (w + 1) + x1] - sat[y1 * (w + 1) + x0] + sat[y0 * (w + 1) + x0];
      out[y * w + x] = s / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

// 1 where a printed line (or digit) is, from a straightened canvas photo.
export function lineMask(rgba, w, h, { strength = 0.82 } = {}) {
  const n = w * h, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  // Local canvas brightness, ignoring the lines themselves: blur, clamp the dark pixels up to it, blur again.
  const r = Math.max(4, Math.round(Math.max(w, h) / 90));
  const b1 = boxBlur(L, w, h, r);
  const lifted = new Float32Array(n);
  for (let i = 0; i < n; i++) lifted[i] = Math.max(L[i], b1[i]);
  const bg = boxBlur(lifted, w, h, r);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = L[i] < bg[i] * strength ? 1 : 0;
  dropSmallInk(mask, w, h, Math.round(Math.max(w, h) * 0.008));
  // Thicken by a pixel so faint or broken bits of line still close their areas.
  const out = mask.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i]) continue;
      if ((x > 0 && mask[i - 1]) || (x < w - 1 && mask[i + 1]) || (y > 0 && mask[i - w]) || (y < h - 1 && mask[i + w])) out[i] = 1;
    }
  }
  return out;
}

// Lines are long; the printed digits and the canvas weave are small blobs of ink. Clear
// every 8-connected blob whose bounding box is shorter than minSpan on both sides.
function dropSmallInk(mask, w, h, minSpan) {
  const n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
  const blob = [];
  for (let s = 0; s < n; s++) {
    if (!mask[s] || seen[s]) continue;
    let sp = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
    blob.length = 0;
    stack[sp++] = s; seen[s] = 1;
    while (sp) {
      const i = stack[--sp]; blob.push(i);
      const x = i % w, y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (mask[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
    }
    if (x1 - x0 < minSpan && y1 - y0 < minSpan) for (const i of blob) mask[i] = 0;
  }
}

// Enclosed areas between lines (4-connected). Areas smaller than minSize (digit holes,
// specks) count as lines. Returns area id per pixel, -1 on lines.
export function areasBetweenLines(mask, w, h, minSize) {
  const n = w * h, area = new Int32Array(n).fill(-1), stack = new Int32Array(n);
  const sizes = [];
  const small = [];
  for (let s = 0; s < n; s++) {
    if (mask[s] || area[s] !== -1) continue;
    const id = sizes.length;
    let sp = 0, size = 0;
    stack[sp++] = s; area[s] = id;
    const members = [];
    while (sp) {
      const i = stack[--sp]; size++;
      if (members.length < minSize) members.push(i);
      const x = i % w;
      if (x > 0 && !mask[i - 1] && area[i - 1] === -1) { area[i - 1] = id; stack[sp++] = i - 1; }
      if (x < w - 1 && !mask[i + 1] && area[i + 1] === -1) { area[i + 1] = id; stack[sp++] = i + 1; }
      if (i >= w && !mask[i - w] && area[i - w] === -1) { area[i - w] = id; stack[sp++] = i - w; }
      if (i < n - w && !mask[i + w] && area[i + w] === -1) { area[i + w] = id; stack[sp++] = i + w; }
    }
    sizes.push(size);
    if (size < minSize) small.push(members);
  }
  for (const m of small) for (const i of m) area[i] = -1;
  // Renumber the areas that are left.
  const remap = new Int32Array(sizes.length).fill(-1);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const a = area[i];
    if (a < 0) continue;
    if (remap[a] < 0) remap[a] = count++;
    area[i] = remap[a];
  }
  return { area, count };
}

// Nearest kit colour for every pixel of the colour scheme picture.
export function kitLabels(rgba, palette) {
  const centers = new Float32Array(palette.length * 3);
  palette.forEach((c, i) => centers.set(rgbToLab(c[0], c[1], c[2]), i * 3));
  return assign(toLab(rgba), centers, palette.length);
}

// How well the colour scheme lines up with the areas for a fit {dx, dy, sx, sy}: canvas pixel
// (x, y) is read from the scheme at ((x - cx) * sx + cx + dx, (y - cy) * sy + cy + dy). The
// score is the share of pixels whose colour is their area's main colour.
function fitScore(area, count, labels, w, h, k, f, step) {
  const counts = new Uint32Array(count * k);
  const cx = w / 2, cy = h / 2;
  for (let y = 0; y < h; y += step) {
    const ry = Math.round((y - cy) * f.sy + cy + f.dy);
    if (ry < 0 || ry >= h) continue;
    for (let x = 0; x < w; x += step) {
      const a = area[y * w + x];
      if (a < 0) continue;
      const rx = Math.round((x - cx) * f.sx + cx + f.dx);
      if (rx < 0 || rx >= w) continue;
      counts[a * k + labels[ry * w + rx]]++;
    }
  }
  let best = 0, total = 0;
  for (let a = 0; a < count; a++) {
    let m = 0;
    for (let c = 0; c < k; c++) { const v = counts[a * k + c]; total += v; if (v > m) m = v; }
    best += m;
  }
  // Pixels read from outside the scheme count against the fit.
  const all = Math.ceil(w / step) * Math.ceil(h / step);
  return best / all;
}

// The canvas face often shows a little less than the colour scheme picture (the print wraps
// round the sides), and crops are never exact, so search scale and shift: a coarse grid,
// then smaller and smaller steps on one setting at a time.
export function alignScheme(area, count, labels, w, h, k) {
  const step = Math.max(1, Math.round(Math.max(w, h) / 300));
  const score = (f) => fitScore(area, count, labels, w, h, k, f, step);
  let best = { dx: 0, dy: 0, sx: 1, sy: 1 };
  best.score = score(best);
  for (let s = 0.8; s <= 1.041; s += 0.03) {
    for (let dy = -0.1; dy <= 0.101; dy += 0.02) {
      for (let dx = -0.1; dx <= 0.101; dx += 0.02) {
        const f = { dx: dx * w, dy: dy * h, sx: s, sy: s };
        f.score = score(f);
        if (f.score > best.score) best = f;
      }
    }
  }
  let move = { dx: 0.01 * w, dy: 0.01 * h, sx: 0.015, sy: 0.015 };
  for (let round = 0; round < 6; round++) {
    let improved = true;
    while (improved) {
      improved = false;
      for (const key of ['dx', 'dy', 'sx', 'sy']) {
        for (const sign of [-1, 1]) {
          const f = { ...best, [key]: best[key] + sign * move[key] };
          f.score = score(f);
          if (f.score > best.score) { best = f; improved = true; }
        }
      }
    }
    move = Object.fromEntries(Object.entries(move).map(([key, v]) => [key, v / 2]));
  }
  return best;
}

// Photos of the scheme are rarely perfectly flat, so after the overall fit each part of the
// picture gets its own small extra shift (a gx x gy grid, smoothly blended in between).
// Returns a function (x, y) -> [schemeX, schemeY].
export function localFit(area, count, labels, w, h, k, fit, gx = 4, gy = 5) {
  const cx = w / 2, cy = h / 2;
  const base = (x, y) => [(x - cx) * fit.sx + cx + fit.dx, (y - cy) * fit.sy + cy + fit.dy];
  const counts = new Uint32Array(count * k), touched = [];
  const step = Math.max(1, Math.round(Math.max(w, h) / 300));
  const score = (x0, y0, x1, y1, ox, oy) => {
    for (const t of touched) counts[t] = 0;
    touched.length = 0;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const a = area[y * w + x];
        if (a < 0) continue;
        const [bx, by] = base(x, y);
        const rx = Math.round(bx + ox), ry = Math.round(by + oy);
        if (rx < 0 || ry < 0 || rx >= w || ry >= h) continue;
        const t = a * k + labels[ry * w + rx];
        if (!counts[t]) touched.push(t);
        counts[t]++;
      }
    }
    const best = new Map();
    for (const t of touched) { const a = (t / k) | 0; best.set(a, Math.max(best.get(a) || 0, counts[t])); }
    let sum = 0;
    for (const v of best.values()) sum += v;
    return sum;
  };
  const r = Math.round(0.025 * Math.max(w, h)), st = Math.max(1, Math.round(0.005 * Math.max(w, h)));
  const shift = [];
  for (let j = 0; j < gy; j++) {
    for (let i = 0; i < gx; i++) {
      const tw = w / gx, th = h / gy;
      const x0 = Math.max(0, Math.round((i - 0.25) * tw)), x1 = Math.min(w, Math.round((i + 1.25) * tw));
      const y0 = Math.max(0, Math.round((j - 0.25) * th)), y1 = Math.min(h, Math.round((j + 1.25) * th));
      let best = { ox: 0, oy: 0, v: score(x0, y0, x1, y1, 0, 0) };
      for (let oy = -r; oy <= r; oy += st) {
        for (let ox = -r; ox <= r; ox += st) {
          const v = score(x0, y0, x1, y1, ox, oy);
          // Prefer smaller shifts on ties.
          if (v > best.v || (v === best.v && Math.hypot(ox, oy) < Math.hypot(best.ox, best.oy))) best = { ox, oy, v };
        }
      }
      shift.push([best.ox, best.oy]);
    }
  }
  return (x, y) => {
    const [bx, by] = base(x, y);
    // Bilinear blend between tile centres.
    const fx = Math.min(gx - 1, Math.max(0, x / (w / gx) - 0.5)), fy = Math.min(gy - 1, Math.max(0, y / (h / gy) - 0.5));
    const i0 = Math.floor(fx), j0 = Math.floor(fy), i1 = Math.min(gx - 1, i0 + 1), j1 = Math.min(gy - 1, j0 + 1);
    const tx = fx - i0, ty = fy - j0;
    const at = (i, j) => shift[j * gx + i];
    const ox = (at(i0, j0)[0] * (1 - tx) + at(i1, j0)[0] * tx) * (1 - ty) + (at(i0, j1)[0] * (1 - tx) + at(i1, j1)[0] * tx) * ty;
    const oy = (at(i0, j0)[1] * (1 - tx) + at(i1, j0)[1] * tx) * (1 - ty) + (at(i0, j1)[1] * (1 - tx) + at(i1, j1)[1] * tx) * ty;
    return [bx + ox, by + oy];
  };
}

// canvasRgba: straightened canvas photo, schemeRgba: colour scheme picture cropped to the
// same artwork, both w x h. palette: the kit's colours in kit order.
export function makeFromCanvas(canvasRgba, schemeRgba, w, h, palette, { strength, fixes } = {}) {
  return paintCanvas(analyseCanvas(canvasRgba, schemeRgba, w, h, palette, { strength }), fixes);
}

// The slow part: lines, areas, fitting the scheme and choosing each area's colour.
export function analyseCanvas(canvasRgba, schemeRgba, w, h, palette, { strength } = {}) {
  const k = palette.length;
  const mask = lineMask(canvasRgba, w, h, { strength });
  const minArea = Math.max(12, Math.round(w * h * 0.00002));
  const { area, count } = areasBetweenLines(mask, w, h, minArea);
  const labels0 = kitLabels(schemeRgba, palette);
  const fit = alignScheme(area, count, labels0, w, h, k);

  // Each area takes the kit colour nearest to its average colour in the scheme, read away
  // from its edges (where a small misfit would read the neighbour).
  const lab = toLab(schemeRgba);
  const sum = new Float64Array(count * 4), sumAll = new Float64Array(count * 4);
  const toScheme = localFit(area, count, labels0, w, h, k, fit);
  const m = 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, a = area[i];
      if (a < 0) continue;
      const [sx, sy] = toScheme(x, y);
      const rx = Math.min(w - 1, Math.max(0, Math.round(sx))), ry = Math.min(h - 1, Math.max(0, Math.round(sy)));
      const j = (ry * w + rx) * 3;
      const inner = x >= m && y >= m && x < w - m && y < h - m &&
        area[i - m] === a && area[i + m] === a && area[i - m * w] === a && area[i + m * w] === a;
      const t = inner ? sum : sumAll;
      t[a * 4] += lab[j]; t[a * 4 + 1] += lab[j + 1]; t[a * 4 + 2] += lab[j + 2]; t[a * 4 + 3]++;
    }
  }
  const kitLab = palette.map((c) => rgbToLab(c[0], c[1], c[2]));
  const areaColour = new Uint8Array(count);
  for (let a = 0; a < count; a++) {
    const t = sum[a * 4 + 3] >= 4 ? sum : sumAll;
    const n = t[a * 4 + 3] + (t === sum ? 0 : sum[a * 4 + 3]);
    const mean = t === sum
      ? [sum[a * 4] / n, sum[a * 4 + 1] / n, sum[a * 4 + 2] / n]
      : [(sumAll[a * 4] + sum[a * 4]) / n, (sumAll[a * 4 + 1] + sum[a * 4 + 1]) / n, (sumAll[a * 4 + 2] + sum[a * 4 + 2]) / n];
    let best = Infinity;
    kitLab.forEach((q, c) => { const d = deltaE2000(mean, q); if (d < best) { best = d; areaColour[a] = c; } });
  }

  return { w, h, palette: palette.map((c) => c.slice(0, 3)), area, count, areaColour, minArea, fit };
}

// Which area a point (0..1) of the picture is in: the area under it, or the nearest one
// when it is on a line.
export function areaAt(an, u, v) {
  const { w, h, area } = an;
  const x0 = Math.min(w - 1, Math.max(0, Math.floor(u * w))), y0 = Math.min(h - 1, Math.max(0, Math.floor(v * h)));
  for (let r = 0; r <= 6; r++) {
    let best = -1, bd = Infinity;
    for (let y = Math.max(0, y0 - r); y <= Math.min(h - 1, y0 + r); y++) {
      for (let x = Math.max(0, x0 - r); x <= Math.min(w - 1, x0 + r); x++) {
        const a = area[y * w + x];
        const d = (x - x0) ** 2 + (y - y0) ** 2;
        if (a >= 0 && d < bd) { bd = d; best = a; }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

// The quick part: colour every pixel, apply the painter's fixes ([u, v, colour] each) and
// build the regions, numbers and outlines.
export function paintCanvas(an, fixes = []) {
  const { w, h, area, minArea } = an;
  const k = an.palette.length;
  const areaColour = an.areaColour.slice();
  for (const [u, v, c] of fixes || []) {
    const a = areaAt(an, u, v);
    if (a >= 0 && c >= 0 && c < k) areaColour[a] = c;
  }
  // Every pixel joins an area; line pixels join the nearest one (breadth-first), so the
  // outlines run along the middle of the printed lines and each printed area keeps its own
  // outline and number, even next to an area of the same colour.
  const n = w * h;
  const comp = new Int32Array(n).fill(-1);
  let queue = [];
  for (let i = 0; i < n; i++) if (area[i] >= 0) { comp[i] = area[i]; queue.push(i); }
  while (queue.length) {
    const next = [];
    for (const i of queue) {
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= n || comp[j] >= 0) continue;
        comp[j] = comp[i]; next.push(j);
      }
    }
    queue = next;
  }
  const labels = new Uint8Array(n);
  const sizes = new Array(an.count).fill(0), used = new Uint32Array(k);
  for (let i = 0; i < n; i++) { const c = areaColour[comp[i]]; labels[i] = c; used[c]++; sizes[comp[i]]++; }
  const regions = labelPoints(comp, sizes, Array.from(areaColour), w, h);
  const edges = edgeSegments(comp, w, h);
  return {
    w, h, palette: an.palette, area: [...used].map((u) => u / n),
    labels, regions, edges, fit: { dx: an.fit.dx / w, dy: an.fit.dy / h, sx: an.fit.sx, sy: an.fit.sy, score: an.fit.score }, areas: an.count,
  };
}
