// Colour order helpers. An "order" is an array of palette indices: order[0] is colour number 1.
import { rgbToLab } from './color.js';

export function lightToDark(palette) {
  return palette
    .map((rgb, i) => ({ i, L: rgbToLab(rgb[0], rgb[1], rgb[2])[0] }))
    .sort((a, b) => b.L - a.L)
    .map((x) => x.i);
}

export function move(order, from, to) {
  const out = order.slice();
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

// Number shown for each palette index.
export function numberOf(order) {
  const n = new Array(order.length);
  order.forEach((p, pos) => { n[p] = pos + 1; });
  return n;
}
