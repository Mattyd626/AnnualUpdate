// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { autoLayout, metrics } = require('../layout.js');

const SHAPES = [1.5, 0.75, 1.33, 0.67, 1, 1.78, 0.56, 1.5];
const portrait = { W: 210, H: 297 }, landscape = { W: 297, H: 210 };

function page(size, textW, textH) {
  const lines = [];
  for (let y = 0; y < textH; y += 8) {
    lines.push({ x: (size.W - textW) / 2, y: (size.H - textH) / 2 + y, w: textW, h: 8 });
  }
  return { ...size, margin: 8, gap: 3, lines, texts: [{ lines }] };
}

for (const [name, size] of Object.entries({ portrait, landscape })) {
  for (const n of [1, 2, 3, 4, 5, 8, 12, 20, 40]) {
    test(`${n} photos, ${name}`, t => {
      const ratios = Array.from({ length: n }, (_, i) => SHAPES[(i * 5 + n) % SHAPES.length]);
      const p = page(size, 100, 64);
      const start = performance.now();
      const { rects } = autoLayout(ratios, p, 3);
      const ms = performance.now() - start;
      const m = metrics(rects, p);
      t.diagnostic(`${ms.toFixed(0)}ms ` + Object.entries(m).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' '));

      assert.equal(rects.length, n);
      rects.forEach((r, i) => {
        assert.ok(Math.abs(r.w / r.h - ratios[i]) < 1e-6, 'keeps the photo shape');
        assert.ok(r.x > 7.9 && r.y > 7.9 && r.x + r.w < size.W - 7.9 && r.y + r.h < size.H - 7.9, 'inside margins');
        for (const o of rects.slice(0, i)) {
          const apart = r.x + r.w <= o.x + 0.01 || o.x + o.w <= r.x + 0.01 || r.y + r.h <= o.y + 0.01 || o.y + o.h <= r.y + 0.01;
          assert.ok(apart, 'photos do not overlap');
        }
      });
      if (n >= 2) {
        assert.ok(m.offX < 0.04 && m.offY < 0.04, 'balanced about the centre');
        assert.ok(m.photoCovered < 0.12, `text covers little of the photos (${m.photoCovered})`);
      }
    });
  }
}

test('no photos', () => assert.deepEqual(autoLayout([], page(portrait, 100, 50)).rects, []));
test('no text', () => assert.equal(autoLayout(SHAPES, { ...page(portrait, 0, 0), texts: [{ lines: [] }] }).rects.length, 8));
test('same seed gives the same layout', () => {
  const p = page(portrait, 100, 50);
  assert.deepEqual(autoLayout(SHAPES, p, 7), autoLayout(SHAPES, p, 7));
});
test('picks the text shape that suits the photos', () => {
  // Same area of text: a tall column leaves room beside it, a wide block above and below.
  const tall = page(portrait, 60, 160).lines, wide = page(portrait, 170, 56).lines;
  const options = { ...page(portrait, 0, 0), texts: [{ lines: tall }, { lines: wide }] };
  assert.equal(autoLayout([1.8, 1.8], options, 1).text, 1, 'two wide photos: above and below');
  assert.equal(autoLayout([0.4, 0.4], options, 1).text, 0, 'two tall photos: either side');
});
test('penalty discourages a shape', () => {
  const { lines } = page(portrait, 100, 48);
  const options = { ...page(portrait, 0, 0), texts: [{ lines, penalty: 3 }, { lines }] };
  assert.equal(autoLayout(SHAPES, options, 1).text, 1);
});
test('text stays off faces even when it has to cover photos', () => {
  const { lines } = page(portrait, 180, 200); // text over most of the page
  const faces = [[{ x: 0.35, y: 0.05, w: 0.3, h: 0.25 }], [{ x: 0.1, y: 0.6, w: 0.2, h: 0.3 }], []];
  const options = { ...page(portrait, 0, 0), texts: [{ lines }], faces };
  for (const seed of [1, 2, 3]) {
    const { rects } = autoLayout([0.75, 1.5, 1.33], options, seed);
    assert.ok(metrics(rects, { ...options, lines }).faceCovered < 0.02);
    for (const r of rects) {
      assert.ok(r.x > 7.9 && r.y > 7.9 && r.x + r.w < 202.1 && r.y + r.h < 289.1, 'without leaving the page');
    }
  }
});
test('photos with more faces are larger', () => {
  const face = { x: 0.4, y: 0.4, w: 0.05, h: 0.08 };
  const crowd = Array(8).fill(face);
  const faces = [crowd, [], [], crowd, [], [], [], []];
  const ratios = Array(8).fill(1.33);
  for (const seed of [1, 2, 3]) {
    const areas = autoLayout(ratios, { ...page(portrait, 100, 100), faces }, seed).rects.map(r => r.w * r.h);
    const mean = pick => { const a = areas.filter((_, i) => pick === (faces[i].length > 0)); return a.reduce((x, y) => x + y) / a.length; };
    assert.ok(mean(true) > 1.3 * mean(false), `${mean(true)} against ${mean(false)}`);
  }
});
test('headMargin keeps text further from faces', () => {
  const { lines } = page(portrait, 130, 200);
  const faces = Array(6).fill([{ x: 0.4, y: 0.35, w: 0.2, h: 0.25 }]);
  for (const headMargin of [0, 5, 10]) {
    const options = { ...page(portrait, 0, 0), texts: [{ lines }], faces, headMargin };
    const { rects } = autoLayout([0.7, 1.4, 0.8, 0.7, 1.3, 0.75], options, 2);
    assert.equal(metrics(rects, { ...options, lines }).headCrowded, 0, `${headMargin}mm clear`);
  }
});
test('headMargin is measured from the edge of the glow', () => {
  const { lines } = page(portrait, 130, 200);
  const faces = Array(4).fill([{ x: 0.4, y: 0.35, w: 0.2, h: 0.25 }]);
  const options = { ...page(portrait, 0, 0), texts: [{ lines }], faces, headMargin: 3, glow: 4 };
  const { rects } = autoLayout([0.7, 1.4, 0.8, 0.7], options, 2);
  assert.equal(metrics(rects, { ...options, lines, headMargin: 7 }).headCrowded, 0, '3mm beyond a 4mm glow');
});
