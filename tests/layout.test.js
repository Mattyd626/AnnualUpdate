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
  return { ...size, margin: 8, gap: 3, lines };
}

for (const [name, size] of Object.entries({ portrait, landscape })) {
  for (const n of [1, 2, 3, 4, 5, 8, 12, 20, 40]) {
    test(`${n} photos, ${name}`, t => {
      const ratios = Array.from({ length: n }, (_, i) => SHAPES[(i * 5 + n) % SHAPES.length]);
      const p = page(size, 100, 64);
      const start = performance.now();
      const rects = autoLayout(ratios, p, 3);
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
        assert.ok(m.photoCovered < 0.05, 'text covers little of the photos');
      }
    });
  }
}

test('no photos', () => assert.deepEqual(autoLayout([], page(portrait, 100, 50)), []));
test('no text', () => assert.equal(autoLayout(SHAPES, { ...page(portrait, 0, 0), lines: [] }).length, 8));
test('same seed gives the same layout', () => {
  const p = page(portrait, 100, 50);
  assert.deepEqual(autoLayout(SHAPES, p, 7), autoLayout(SHAPES, p, 7));
});
