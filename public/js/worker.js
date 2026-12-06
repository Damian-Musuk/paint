import { makePaintByNumbers } from './lib/pipeline.js';
import { findRecipe } from './lib/mixing.js';

self.onmessage = (e) => {
  const { id, rgba, w, h, colours, recipes, palette } = e.data;
  const t0 = performance.now();
  const result = makePaintByNumbers(rgba, w, h, colours, { palette });
  result.recipes = recipes ? result.palette.map((rgb) => findRecipe(rgb)) : null;
  result.ms = Math.round(performance.now() - t0);
  self.postMessage({ id, result }, [result.labels.buffer, result.edges.buffer]);
};
