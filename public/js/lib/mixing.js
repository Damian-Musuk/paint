// Paint mixing recipes from the user's five acrylics.
//
// Uses a two-constant Kubelka-Munk model over 31 wavelength bands (400-700 nm): each
// paint has a reflectance curve and a scattering strength, a mix's absorption (K) and
// scattering (S) are the weighted sums of its paints', and the mixed reflectance is
// turned into a colour with the CIE 1931 observer. This behaves like real pigment
// (yellow + blue = green, red + yellow = orange, white lightens, black dominates),
// unlike averaging RGB. Curves are estimates for typical student acrylics.
import { linearToSrgb, rgbToLab, deltaE2000 } from './color.js';

const BANDS = Array.from({ length: 31 }, (_, i) => 400 + i * 10);
const sig = (x) => 1 / (1 + Math.exp(-x));
const gauss = (l, mu, s1, s2) => Math.exp(-0.5 * ((l - mu) / (l < mu ? s1 : s2)) ** 2);

export const PAINTS = [
  { id: 'red', name: 'Red', scatter: 0.3, curve: (l) => 0.045 + 0.04 * gauss(l, 420, 20, 20) + 0.82 * sig((l - 598) / 9) },
  { id: 'yellow', name: 'Yellow', scatter: 0.35, curve: (l) => 0.05 + 0.85 * sig((l - 503) / 11) },
  { id: 'blue', name: 'Blue', scatter: 0.12, curve: (l) => 0.035 + 0.5 * gauss(l, 462, 30, 32) + 0.12 * sig((l - 690) / 10) },
  { id: 'black', name: 'Black', scatter: 0.2, curve: () => 0.035 },
  { id: 'white', name: 'White', scatter: 1.0, curve: (l) => 0.9 - 0.08 * sig((410 - l) / 6) },
];

// CIE 1931 2-degree observer, Wyman, Sloan & Shirley (2013) multi-lobe fit.
const CMF = BANDS.map((l) => [
  1.056 * gauss(l, 599.8, 37.9, 31.0) + 0.362 * gauss(l, 442.0, 16.0, 26.7) - 0.065 * gauss(l, 501.1, 20.4, 26.2),
  0.821 * gauss(l, 568.8, 46.9, 40.5) + 0.286 * gauss(l, 530.9, 16.3, 31.1),
  1.217 * gauss(l, 437.0, 11.8, 36.0) + 0.681 * gauss(l, 459.0, 26.0, 13.8),
]);
const WHITE_XYZ = CMF.reduce((a, c) => [a[0] + c[0], a[1] + c[1], a[2] + c[2]], [0, 0, 0]);

function ksFromR(R) {
  R = Math.min(0.995, Math.max(0.003, R));
  return ((1 - R) ** 2) / (2 * R);
}
function rFromKs(ks) {
  return 1 + ks - Math.sqrt(ks * ks + 2 * ks);
}

function prepare(paints) {
  return paints.map((p) => ({ ...p, S: p.scatter, K: BANDS.map((l) => ksFromR(p.curve(l)) * p.scatter) }));
}
const PREPARED = prepare(PAINTS);

// Mixed reflectance -> XYZ with the reflector of 1.0 mapped to D65 white.
function spectrumToXyz(R) {
  let X = 0, Y = 0, Z = 0;
  for (let i = 0; i < R.length; i++) { X += R[i] * CMF[i][0]; Y += R[i] * CMF[i][1]; Z += R[i] * CMF[i][2]; }
  return [X / WHITE_XYZ[0] * 0.95047, Y / WHITE_XYZ[1], Z / WHITE_XYZ[2] * 1.08883];
}

function xyzToLab([x, y, z]) {
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(x / 0.95047), fy = f(y), fz = f(z / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function xyzToRgb([x, y, z]) {
  return [
    3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
    -0.9692660 * x + 1.8760108 * y + 0.0415560 * z,
    0.0556434 * x - 0.2040259 * y + 1.0572252 * z,
  ].map(linearToSrgb);
}

// weights: array aligned with paints (any scale). Returns XYZ of the mix.
function mixXyz(weights, paints = PREPARED) {
  let S = 0;
  for (let i = 0; i < paints.length; i++) S += (weights[i] || 0) * paints[i].S;
  if (!S) return [0, 0, 0];
  const R = new Array(BANDS.length);
  for (let b = 0; b < BANDS.length; b++) {
    let K = 0;
    for (let i = 0; i < paints.length; i++) if (weights[i]) K += weights[i] * paints[i].K[b];
    R[b] = rFromKs(K / S);
  }
  return spectrumToXyz(R);
}

export function mixRgb(weights, paints = PREPARED) {
  return xyzToRgb(mixXyz(weights, paints));
}

export function mixLab(weights, paints = PREPARED) {
  return xyzToLab(mixXyz(weights, paints));
}

// What each tube looks like on its own, for swatches.
export const PAINT_RGB = Object.fromEntries(PAINTS.map((p, i) => {
  const w = PAINTS.map((_, j) => (j === i ? 1 : 0));
  return [p.id, mixRgb(w)];
}));

function score(weights, targetLab, paints) {
  const de = deltaE2000(mixLab(weights, paints), targetLab);
  const used = weights.reduce((n, w) => n + (w > 0 ? 1 : 0), 0);
  return de + 0.35 * Math.max(0, used - 1); // prefer simpler mixes when it barely matters
}

function* compositions(total, n) {
  if (n === 1) { yield [total]; return; }
  for (let i = 0; i <= total; i++) for (const rest of compositions(total - i, n - 1)) yield [i, ...rest];
}

let COARSE = null;
function coarseTable(paints) {
  if (COARSE) return COARSE;
  COARSE = [];
  for (const w of compositions(20, paints.length)) {
    COARSE.push({ w, lab: mixLab(w, paints), used: w.filter((v) => v > 0).length });
  }
  return COARSE;
}

// Best recipe for an sRGB colour. Returns weights in percent (integers summing to 100).
export function findRecipe(rgb, { paints = PREPARED } = {}) {
  const targetLab = rgbToLab(rgb[0], rgb[1], rgb[2]);
  // 1. coarse search in 5% steps
  let best = null, bs = Infinity;
  for (const e of coarseTable(paints)) {
    const s = deltaE2000(e.lab, targetLab) + 0.35 * Math.max(0, e.used - 1);
    if (s < bs) { bs = s; best = e.w; }
  }
  // 2. refine in 1% steps by moving one percent between paints
  let w = best.map((v) => v * 5);
  bs = score(w, targetLab, paints);
  for (let iter = 0; iter < 400; iter++) {
    let improved = false;
    for (let a = 0; a < w.length; a++) for (let b = 0; b < w.length; b++) {
      if (a === b || w[a] === 0) continue;
      for (const step of [5, 2, 1]) {
        if (w[a] < step) continue;
        w[a] -= step; w[b] += step;
        const s = score(w, targetLab, paints);
        if (s < bs - 1e-6) { bs = s; improved = true; }
        else { w[a] += step; w[b] -= step; }
      }
    }
    if (!improved) break;
  }
  const mixed = mixRgb(w, paints);
  return {
    percents: Object.fromEntries(paints.map((p, i) => [p.id, w[i]])),
    mixed,
    deltaE: deltaE2000(mixLab(w, paints), targetLab),
  };
}

// "Yellow 40% · Red 45% · White 10% · Blue 5% ≈ 8 parts yellow, 9 red, 2 white, a touch of blue"
export function describeRecipe(percents, paints = PAINTS) {
  const items = paints
    .map((p) => ({ name: p.name, pct: percents[p.id] || 0 }))
    .filter((x) => x.pct > 0)
    .sort((a, b) => b.pct - a.pct);
  const pctText = items.map((x) => `${x.name} ${x.pct}%`).join(' · ');
  const parts = items.map((x) => {
    if (x.pct < 5) return `a touch of ${x.name.toLowerCase()}`;
    const n = Math.round(x.pct / 5);
    return `${n} part${n === 1 ? '' : 's'} ${x.name.toLowerCase()}`;
  });
  // The example in the spec says "8 parts yellow, 9 red": name "parts" once only.
  let seenParts = false;
  const partsText = parts.map((t) => {
    if (!t.includes(' part')) return t;
    if (seenParts) return t.replace(/ parts? /, ' ');
    seenParts = true; return t;
  }).join(', ');
  return items.length === 1 ? `${items[0].name} straight from the tube` : `${pctText} ≈ ${partsText}`;
}

// One short tip for mixing a recipe by hand, shown beside the palette in the Quest.
export function mixingTip(percents) {
  const p = (id) => percents[id] || 0;
  const used = PAINTS.filter((x) => p(x.id) > 0);
  if (used.length <= 1) return 'Straight from the tube: no mixing needed.';
  if (p('white') >= 50) return 'Start with the white and add the colour a little at a time: it is easier to darken than to lighten.';
  if (p('black') > 0 && p('black') < 15) return 'Black is strong: add it last, a tiny dab at a time.';
  if (p('blue') > 0 && p('yellow') > 0 && p('blue') < p('yellow')) return 'Start with the yellow and add blue bit by bit: blue takes over fast.';
  return 'Start with the biggest part, add the others a little at a time, and check against the target swatch.';
}
