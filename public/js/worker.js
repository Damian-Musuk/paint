import { makePaintByNumbers } from './lib/pipeline.js';
import { warp, analyseCanvas, paintCanvas } from './lib/canvasimport.js';
import { findRecipe } from './lib/mixing.js';

// The last traced canvas, so a number fix only redoes the quick part.
let traced = null;

self.onmessage = (e) => {
  const d = e.data;
  const t0 = performance.now();
  let result;
  if (d.canvas) {
    // d.canvas: { key, rgba, w, h, corners (pixels) } of the canvas photo; d.rgba: the
    // colour scheme already cropped to d.w x d.h.
    const c = d.canvas;
    if (!traced || traced.key !== c.key) {
      const straight = warp(c.rgba, c.w, c.h, c.corners, d.w, d.h);
      traced = { key: c.key, an: analyseCanvas(straight, d.rgba, d.w, d.h, d.palette) };
    }
    result = paintCanvas(traced.an, d.fixes);
  } else {
    result = makePaintByNumbers(d.rgba, d.w, d.h, d.colours, { palette: d.palette });
  }
  result.recipes = d.recipes ? result.palette.map((rgb) => findRecipe(rgb)) : null;
  result.ms = Math.round(performance.now() - t0);
  self.postMessage({ id: d.id, result }, [result.labels.buffer, result.edges.buffer]);
};
