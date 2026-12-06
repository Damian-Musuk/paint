// Reduce an image to k colours with k-means in Lab space (k-means++ seeding, fixed seed
// so the same picture and colour count always give the same result).
import { rgbToLab, labToRgb } from './color.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// rgba: Uint8ClampedArray (w*h*4). Returns Float32Array of Lab triples.
export function toLab(rgba) {
  const n = rgba.length / 4;
  const lab = new Float32Array(n * 3);
  const cache = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    let v = cache.get(key);
    if (!v) { v = rgbToLab(r, g, b); cache.set(key, v); }
    lab[i * 3] = v[0]; lab[i * 3 + 1] = v[1]; lab[i * 3 + 2] = v[2];
  }
  return lab;
}

function nearest(lab, i, centers, k) {
  let best = 0, bd = Infinity;
  const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
  for (let c = 0; c < k; c++) {
    const dL = L - centers[c * 3], dA = A - centers[c * 3 + 1], dB = B - centers[c * 3 + 2];
    const d = dL * dL + dA * dA + dB * dB;
    if (d < bd) { bd = d; best = c; }
  }
  return [best, bd];
}

// Returns { centers: Float32Array(k*3) Lab, k } fitted to a sample of the pixels.
export function kmeans(lab, k, { maxSample = 20000, iterations = 20, seed = 1 } = {}) {
  const n = lab.length / 3;
  const rand = rng(seed);
  const step = Math.max(1, Math.floor(n / maxSample));
  const idx = [];
  for (let i = 0; i < n; i += step) idx.push(i);
  const m = idx.length;
  k = Math.min(k, m);
  const centers = new Float32Array(k * 3);
  // k-means++ seeding
  const first = idx[Math.floor(rand() * m)];
  centers.set(lab.subarray(first * 3, first * 3 + 3), 0);
  const d2 = new Float64Array(m).fill(Infinity);
  for (let c = 1; c < k; c++) {
    let sum = 0;
    for (let j = 0; j < m; j++) {
      const i = idx[j];
      const dL = lab[i * 3] - centers[(c - 1) * 3], dA = lab[i * 3 + 1] - centers[(c - 1) * 3 + 1], dB = lab[i * 3 + 2] - centers[(c - 1) * 3 + 2];
      const d = dL * dL + dA * dA + dB * dB;
      if (d < d2[j]) d2[j] = d;
      sum += d2[j];
    }
    let r = rand() * sum, pick = idx[m - 1];
    for (let j = 0; j < m; j++) { r -= d2[j]; if (r <= 0) { pick = idx[j]; break; } }
    centers.set(lab.subarray(pick * 3, pick * 3 + 3), c * 3);
  }
  const sums = new Float64Array(k * 3), counts = new Uint32Array(k);
  for (let it = 0; it < iterations; it++) {
    sums.fill(0); counts.fill(0);
    for (let j = 0; j < m; j++) {
      const i = idx[j];
      const [c] = nearest(lab, i, centers, k);
      sums[c * 3] += lab[i * 3]; sums[c * 3 + 1] += lab[i * 3 + 1]; sums[c * 3 + 2] += lab[i * 3 + 2];
      counts[c]++;
    }
    let moved = 0;
    for (let c = 0; c < k; c++) {
      if (!counts[c]) continue;
      for (let t = 0; t < 3; t++) {
        const v = sums[c * 3 + t] / counts[c];
        moved += Math.abs(v - centers[c * 3 + t]);
        centers[c * 3 + t] = v;
      }
    }
    if (moved < 0.01 * k) break;
  }
  return { centers, k };
}

// Label every pixel with its nearest centre.
export function assign(lab, centers, k) {
  const n = lab.length / 3;
  const labels = new Uint8Array(n);
  for (let i = 0; i < n; i++) labels[i] = nearest(lab, i, centers, k)[0];
  return labels;
}

export function centersToRgb(centers, k) {
  const out = [];
  for (let c = 0; c < k; c++) out.push(labToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]));
  return out;
}
