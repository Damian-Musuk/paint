// Photo -> paint-by-numbers. Pure function so it runs in a worker and in tests.
import { toLab, kmeans, assign, centersToRgb } from './quantize.js';
import { modeFilter, mergeSmall, components, labelPoints } from './regions.js';

// Horizontal and vertical edge segments between regions, merged into runs.
// Each segment is [x1, y1, x2, y2] in pixel-corner coordinates.
export function edgeSegments(comp, w, h) {
  const segs = [];
  // vertical edges between x and x+1
  for (let x = 0; x < w - 1; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const diff = y < h && comp[y * w + x] !== comp[y * w + x + 1];
      if (diff && start < 0) start = y;
      if (!diff && start >= 0) { segs.push(x + 1, start, x + 1, y); start = -1; }
    }
  }
  // horizontal edges between y and y+1
  for (let y = 0; y < h - 1; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const diff = x < w && comp[y * w + x] !== comp[(y + 1) * w + x];
      if (diff && start < 0) start = x;
      if (!diff && start >= 0) { segs.push(start, y + 1, x, y + 1); start = -1; }
    }
  }
  return new Float32Array(segs);
}

export function makePaintByNumbers(rgba, w, h, colours, { seed = 1 } = {}) {
  const lab = toLab(rgba);
  const { centers, k } = kmeans(lab, colours, { seed });
  let labels = assign(lab, centers, k);
  labels = modeFilter(labels, w, h, k, 2);
  const minSize = Math.max(24, Math.round(w * h * 0.00035));
  labels = mergeSmall(labels, w, h, minSize);

  // Drop colours that no longer appear and reindex 0..n-1.
  const rgbAll = centersToRgb(centers, k);
  const used = new Uint32Array(k);
  for (let i = 0; i < labels.length; i++) used[labels[i]]++;
  const remap = new Int16Array(k).fill(-1);
  const palette = [], area = [];
  for (let c = 0; c < k; c++) if (used[c]) { remap[c] = palette.length; palette.push(rgbAll[c]); area.push(used[c] / labels.length); }
  for (let i = 0; i < labels.length; i++) labels[i] = remap[labels[i]];

  const { comp, sizes, colour } = components(labels, w, h);
  const regions = labelPoints(comp, sizes, colour, w, h);
  const edges = edgeSegments(comp, w, h);
  return { w, h, palette, area, labels, regions, edges };
}
