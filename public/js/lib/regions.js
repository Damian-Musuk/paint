// Turn a per-pixel colour label map into clean paintable regions: smooth speckles,
// merge regions too small to paint, and find where each region's number fits best.

// Majority filter (3x3) to remove single-pixel noise.
export function modeFilter(labels, w, h, k, passes = 1) {
  let src = labels;
  const counts = new Uint16Array(k);
  for (let p = 0; p < passes; p++) {
    const dst = new Uint8Array(src.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        counts.fill(0);
        let best = src[y * w + x], bc = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const l = src[yy * w + xx];
            const c = ++counts[l];
            if (c > bc) { bc = c; best = l; }
          }
        }
        // keep the centre colour on ties
        dst[y * w + x] = counts[src[y * w + x]] === bc ? src[y * w + x] : best;
      }
    }
    src = dst;
  }
  return src;
}

// 4-connected components. Returns { comp: Int32Array, sizes: number[], colour: number[] }.
export function components(labels, w, h) {
  const n = w * h;
  const comp = new Int32Array(n).fill(-1);
  const sizes = [], colour = [];
  const stack = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const id = sizes.length, l = labels[s];
    let sp = 0, size = 0;
    stack[sp++] = s; comp[s] = id;
    while (sp) {
      const i = stack[--sp]; size++;
      const x = i % w, y = (i - x) / w;
      if (x > 0 && comp[i - 1] === -1 && labels[i - 1] === l) { comp[i - 1] = id; stack[sp++] = i - 1; }
      if (x < w - 1 && comp[i + 1] === -1 && labels[i + 1] === l) { comp[i + 1] = id; stack[sp++] = i + 1; }
      if (y > 0 && comp[i - w] === -1 && labels[i - w] === l) { comp[i - w] = id; stack[sp++] = i - w; }
      if (y < h - 1 && comp[i + w] === -1 && labels[i + w] === l) { comp[i + w] = id; stack[sp++] = i + w; }
    }
    sizes.push(size); colour.push(l);
  }
  return { comp, sizes, colour };
}

// Repaint regions smaller than minSize with the colour of the neighbour they share most border with.
export function mergeSmall(labels, w, h, minSize, maxRounds = 12) {
  labels = labels.slice();
  for (let round = 0; round < maxRounds; round++) {
    const { comp, sizes, colour } = components(labels, w, h);
    const small = sizes.map((s) => s < minSize);
    if (!small.some(Boolean)) break;
    const border = new Map(); // compId -> Map(neighbourCompId -> shared edge length)
    const bump = (a, nb) => {
      let m = border.get(a); if (!m) { m = new Map(); border.set(a, m); }
      m.set(nb, (m.get(nb) || 0) + 1);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, a = comp[i];
        if (x < w - 1) { const b = comp[i + 1]; if (a !== b) { if (small[a]) bump(a, b); if (small[b]) bump(b, a); } }
        if (y < h - 1) { const b = comp[i + w]; if (a !== b) { if (small[a]) bump(a, b); if (small[b]) bump(b, a); } }
      }
    }
    const newColour = colour.slice();
    // Smallest first, so specks join their surroundings rather than each other.
    const order = sizes.map((s, i) => i).filter((i) => small[i]).sort((p, q) => sizes[p] - sizes[q]);
    // Decide one at a time with neighbours' current colours, so two specks never swap.
    for (const id of order) {
      const m = border.get(id); if (!m) continue;
      const byColour = new Map();
      for (const [nb, c] of m) {
        const col = newColour[nb];
        if (col === newColour[id]) continue;
        byColour.set(col, (byColour.get(col) || 0) + c * (small[nb] ? 1 : 4));
      }
      let best = -1, bc = -1;
      for (const [col, c] of byColour) if (c > bc) { bc = c; best = col; }
      if (best >= 0) newColour[id] = best;
    }
    let changed = false;
    for (let i = 0; i < labels.length; i++) {
      const nc = newColour[comp[i]];
      if (nc !== labels[i]) { labels[i] = nc; changed = true; }
    }
    if (!changed) break;
  }
  return labels;
}

// Chamfer distance to the region edge (or image edge), for every pixel.
export function edgeDistance(comp, w, h) {
  const INF = 1e9, d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, c = comp[i];
    const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
      comp[i - 1] !== c || comp[i + 1] !== c || comp[i - w] !== c || comp[i + w] !== c;
    d[i] = edge ? 1 : INF;
  }
  const a = 1, b = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, c = comp[i]; let v = d[i];
    if (x > 0 && comp[i - 1] === c) v = Math.min(v, d[i - 1] + a);
    if (y > 0 && comp[i - w] === c) v = Math.min(v, d[i - w] + a);
    if (x > 0 && y > 0 && comp[i - w - 1] === c) v = Math.min(v, d[i - w - 1] + b);
    if (x < w - 1 && y > 0 && comp[i - w + 1] === c) v = Math.min(v, d[i - w + 1] + b);
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x, c = comp[i]; let v = d[i];
    if (x < w - 1 && comp[i + 1] === c) v = Math.min(v, d[i + 1] + a);
    if (y < h - 1 && comp[i + w] === c) v = Math.min(v, d[i + w] + a);
    if (x < w - 1 && y < h - 1 && comp[i + w + 1] === c) v = Math.min(v, d[i + w + 1] + b);
    if (x > 0 && y < h - 1 && comp[i + w - 1] === c) v = Math.min(v, d[i + w - 1] + b);
    d[i] = v;
  }
  return d;
}

// One label point per region: deep inside it (near the furthest point from its edge),
// and among the points nearly as deep, the one closest to the region's middle, so a
// number sits in the centre of a long band rather than at its end.
export function labelPoints(comp, sizes, colour, w, h) {
  const d = edgeDistance(comp, w, h);
  const n = sizes.length;
  const best = new Float32Array(n).fill(-1);
  const sx = new Float64Array(n), sy = new Float64Array(n);
  for (let i = 0; i < comp.length; i++) {
    const c = comp[i];
    if (d[i] > best[c]) best[c] = d[i];
    sx[c] += i % w; sy[c] += Math.floor(i / w);
  }
  const at = new Int32Array(n).fill(-1), atDist = new Float64Array(n).fill(Infinity);
  for (let i = 0; i < comp.length; i++) {
    const c = comp[i];
    if (d[i] < best[c] * 0.85 - 0.01) continue;
    const dx = i % w - sx[c] / sizes[c], dy = Math.floor(i / w) - sy[c] / sizes[c];
    const dist = dx * dx + dy * dy;
    if (dist < atDist[c]) { atDist[c] = dist; at[c] = i; }
  }
  return sizes.map((size, id) => ({
    id, colour: colour[id], size,
    x: at[id] % w + 0.5, y: Math.floor(at[id] / w) + 0.5, radius: d[at[id]],
  }));
}

// Boundary pixels: 1 where the right or lower neighbour is in a different region.
export function outlineMask(comp, w, h) {
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if ((x < w - 1 && comp[i + 1] !== comp[i]) || (y < h - 1 && comp[i + w] !== comp[i])) m[i] = 1;
  }
  return m;
}
