import test from 'node:test';
import assert from 'node:assert/strict';
import { findRecipe, describeRecipe, mixRgb, PAINTS, PAINT_RGB } from '../public/js/lib/mixing.js';
import { rgbToLab } from '../public/js/lib/color.js';

const idx = (id) => PAINTS.findIndex((p) => p.id === id);

test('yellow and blue mix to a green, not grey', () => {
  const w = [0, 0, 0, 0, 0]; w[idx('yellow')] = 70; w[idx('blue')] = 30;
  const [r, g, b] = mixRgb(w);
  assert.ok(g > r && g > b, `expected green, got ${[r, g, b]}`);
});

test('white lightens', () => {
  const red = [0, 0, 0, 0, 0]; red[idx('red')] = 1;
  const pink = [0, 0, 0, 0, 0]; pink[idx('red')] = 1; pink[idx('white')] = 3;
  assert.ok(rgbToLab(...mixRgb(pink))[0] > rgbToLab(...mixRgb(red))[0] + 15);
});

test('recipes sum to 100 and get close to reachable colours', () => {
  for (const rgb of [[120, 160, 60], [230, 170, 150], [90, 60, 40], [200, 200, 200], [40, 80, 140]]) {
    const r = findRecipe(rgb);
    const sum = Object.values(r.percents).reduce((a, b) => a + b, 0);
    assert.equal(sum, 100);
    assert.ok(r.deltaE < 12, `${rgb} deltaE ${r.deltaE.toFixed(1)}`);
  }
});

test('a pure paint colour comes back as that paint', () => {
  const r = findRecipe(PAINT_RGB.white);
  assert.equal(r.percents.white, 100);
});

test('describes a recipe like the spec example', () => {
  const text = describeRecipe({ yellow: 40, red: 45, white: 10, blue: 3, black: 0 });
  assert.equal(text, 'Red 45% · Yellow 40% · White 10% · Blue 3% ≈ 9 parts red, 8 yellow, 2 white, a touch of blue');
});

test('mixing tips fit the recipe', async () => {
  const { mixingTip } = await import('../public/js/lib/mixing.js');
  assert.match(mixingTip({ red: 100 }), /straight from the tube/i);
  assert.match(mixingTip({ white: 70, red: 30 }), /start with the white/i);
  assert.match(mixingTip({ red: 60, yellow: 35, black: 5 }), /black is strong/i);
  assert.match(mixingTip({ yellow: 70, blue: 30 }), /start with the yellow/i);
  assert.match(mixingTip({ red: 50, blue: 50 }), /biggest part/i);
});
