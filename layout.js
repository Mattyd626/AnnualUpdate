/*
 * Auto layout. Pure geometry, no DOM; all units are millimetres.
 *
 * Photos are never cropped. They are grouped into four blocks (top, bottom,
 * left, right) that sit around the text. Each block is a "slicing tree": pairs
 * of photos/groups placed side by side or stacked, sized so their edges line up
 * exactly. Simulated annealing then shuffles photos between blocks and reshapes
 * the trees to minimise cost(), which weighs text overlap (above all over faces), balance about the
 * page centre, unused space, and uneven photo sizes. The caller can offer several
 * shapes for the text box; the search picks one along with the arrangement.
 */
(function (root) {
  'use strict';

  const TOP = 0, BOTTOM = 1, LEFT = 2, RIGHT = 3;
  const RESTARTS = 8;
  const MAX_RESTARTS = 24; // when a face is still covered
  const TEXT_PADDING = 4;

  function rng(seed) { // mulberry32
    let a = (seed * 2654435761) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- slicing trees: leaf {i} or node {stack, a, b} ---------- */

  const clone = n => !n ? null : n.a
    ? { stack: n.stack, a: clone(n.a), b: clone(n.b) }
    : { i: n.i };

  function collect(n, out) {
    if (!n) return out;
    out.push(n);
    if (n.a) { collect(n.a, out); collect(n.b, out); }
    return out;
  }

  // With fixed gaps, a tree's height is linear in its width: h = k*w + c.
  function measure(n, ratios, gap) {
    if (!n.a) { n.k = 1 / ratios[n.i]; n.c = 0; return; }
    const { a, b } = n;
    measure(a, ratios, gap);
    measure(b, ratios, gap);
    if (n.stack) {
      n.k = a.k + b.k;
      n.c = a.c + b.c + gap;
    } else {
      n.k = 1 / (1 / a.k + 1 / b.k);
      n.c = (a.c / a.k + b.c / b.k - gap) * n.k;
    }
  }

  function place(n, x, y, w, out) {
    const h = n.k * w + n.c;
    if (!n.a) { out[n.i] = { x, y, w, h }; return; }
    if (n.stack) {
      place(n.a, x, y, w, out);
      place(n.b, x, y + n.a.k * w + n.a.c + out.gap, w, out);
    } else {
      const wa = (h - n.a.c) / n.a.k;
      place(n.a, x, y, wa, out);
      place(n.b, x + wa + out.gap, y, w - wa - out.gap, out);
    }
  }

  /* ---------- turning a candidate into rectangles ---------- */

  function compose(state, ratios, page) {
    const { W, H, margin: m, gap } = page;
    const [top, bottom, left, right] = state.blocks;
    const s = state.scale;
    const rects = [];
    rects.gap = gap;
    const blocks = [];
    for (const t of state.blocks) if (t) measure(t, ratios, gap);

    const widthFor = (t, h) => (h - t.c) / t.k;
    const heightFor = (t, w) => t.k * w + t.c;
    const add = (t, x, y, w, h) => {
      blocks.push({ x, y, w, h });
      place(t, x, y, w, rects);
    };

    // The primary pair spans the page; the other pair fits in what is left.
    let x0 = m, x1 = W - m, y0 = m, y1 = H - m;
    const rows = () => {
      const span = x1 - x0;
      let a = 0, b = 0;
      if (top) { const w = span * s[TOP]; a = heightFor(top, w); add(top, x0 + (span - w) / 2, y0, w, a); }
      if (bottom) { const w = span * s[BOTTOM]; b = heightFor(bottom, w); add(bottom, x0 + (span - w) / 2, y1 - b, w, b); }
      if (top) y0 += a + gap;
      if (bottom) y1 -= b + gap;
    };
    const cols = () => {
      const span = y1 - y0;
      let a = 0, b = 0;
      if (left) { const h = span * s[LEFT]; a = widthFor(left, h); add(left, x0, y0 + (span - h) / 2, a, h); }
      if (right) { const h = span * s[RIGHT]; b = widthFor(right, h); add(right, x1 - b, y0 + (span - h) / 2, b, h); }
      if (left) x0 += a + gap;
      if (right) x1 -= b + gap;
    };
    if (state.rowsFirst) {
      rows();
      if ((left || right) && y1 - y0 < 10) return null;
      cols();
    } else {
      cols();
      if ((top || bottom) && x1 - x0 < 10) return null;
      rows();
    }
    for (const r of rects) if (!(r.w > 3 && r.h > 3)) return null;
    return { rects, blocks };
  }

  /* ---------- scoring ---------- */

  const intersection = (a, b) =>
    Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

  function metrics(rects, page) {
    const { W, H, lines } = page;
    const textArea = lines.reduce((sum, l) => sum + l.w * l.h, 0);
    let faceCovered = 0;
    let area = 0, mx = 0, my = 0, covered = 0, worst = 0, logs = 0, logs2 = 0;
    rects.forEach((r, i) => {
      const a = r.w * r.h;
      let hit = 0;
      for (const l of lines) hit += intersection(r, l);
      area += a;
      mx += a * (r.x + r.w / 2);
      my += a * (r.y + r.h / 2);
      if (hit && page.faces) {
        for (const f of page.faces[i] || []) {
          const face = { x: r.x + f.x * r.w, y: r.y + f.y * r.h, w: f.w * r.w, h: f.h * r.h };
          let over = 0;
          for (const l of lines) over += intersection(face, l);
          faceCovered += Math.min(1, over / (face.w * face.h));
        }
      }
      covered += hit;
      worst = Math.max(worst, hit / a);
      const lg = Math.log(a);
      logs += lg;
      logs2 += lg * lg;
    });
    const n = rects.length;
    return {
      faceCovered, // total over all faces, 1 = one face fully hidden
      textOverlap: textArea ? covered / textArea : 0,
      photoCovered: covered / area,
      worstCovered: worst,
      offX: Math.abs(mx / area / W - 0.5),
      offY: Math.abs(my / area / H - 0.5),
      fill: (area - covered) / Math.max(W * H - textArea, W * H * 0.2),
      unevenness: Math.max(0, logs2 / n - (logs / n) ** 2),
    };
  }

  function cost(made, page) {
    if (!made) return 5000;
    const { blocks, rects } = made;
    const pageArea = page.W * page.H;
    let clash = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const inner = { x: page.margin, y: page.margin, w: page.W - 2 * page.margin, h: page.H - 2 * page.margin };
      clash += b.w * b.h - intersection(b, inner);
      for (let j = 0; j < i; j++) {
        // Grow by the gap so neighbouring blocks also keep their distance.
        const g = page.gap - 0.01;
        const o = blocks[j];
        clash += intersection({ x: b.x - g, y: b.y - g, w: b.w + 2 * g, h: b.h + 2 * g }, o);
      }
    }
    const m = metrics(rects, page);
    // Leaving the page or overlapping must cost more than anything it could gain.
    return (clash > 0.5 ? 1000 + 100 * clash / pageArea : 0) +
      (m.faceCovered > 0 ? 0.5 + 6 * m.faceCovered : 0) +
      4 * m.textOverlap + 1.5 * m.worstCovered +
      10 * (m.offX + m.offY) +
      2 * (1 - m.fill) +
      0.7 * m.unevenness + (page.penalty || 0);
  }

  /* ---------- search ---------- */

  function insertLeaf(state, block, leaf, rand) {
    const tree = state.blocks[block];
    if (!tree) { state.blocks[block] = leaf; return; }
    const nodes = collect(tree, []);
    const at = nodes[Math.floor(rand() * nodes.length)];
    const old = Object.assign({}, at);
    delete at.i;
    at.stack = rand() < 0.5;
    [at.a, at.b] = rand() < 0.5 ? [old, leaf] : [leaf, old];
  }

  function removeLeaf(state, index) {
    const strip = n => {
      if (!n) return null;
      if (!n.a) return n.i === index ? null : n;
      n.a = strip(n.a);
      n.b = strip(n.b);
      return !n.a ? n.b : !n.b ? n.a : n;
    };
    state.blocks = state.blocks.map(strip);
  }

  function mutate(old, n, shapes, rand) {
    const state = { text: old.text, rowsFirst: old.rowsFirst, scale: old.scale.slice(), blocks: old.blocks.map(clone) };
    if (shapes > 1 && rand() < 0.12) {
      state.text = Math.floor(rand() * shapes);
      if (rand() < 0.5) return state; // otherwise reshape the photos to match
    }
    const pick = rand();
    const all = [];
    for (const t of state.blocks) collect(t, all);
    if (pick < 0.35) {
      const i = Math.floor(rand() * n);
      removeLeaf(state, i);
      const b = Math.floor(rand() * 4);
      if (!state.blocks[b]) state.scale[b] = 0.25 + 0.75 * rand();
      insertLeaf(state, b, { i }, rand);
    } else if (pick < 0.55) {
      const leaves = all.filter(x => !x.a);
      const p = leaves[Math.floor(rand() * n)], q = leaves[Math.floor(rand() * n)];
      [p.i, q.i] = [q.i, p.i];
    } else if (pick < 0.72) {
      const nodes = all.filter(x => x.a);
      if (nodes.length) { const p = nodes[Math.floor(rand() * nodes.length)]; p.stack = !p.stack; }
    } else if (pick < 0.95) {
      const b = Math.floor(rand() * 4);
      state.scale[b] = rand() < 0.3 ? 1 : Math.min(1, Math.max(0.25, state.scale[b] + (rand() - 0.5) * 0.3));
    } else if (pick < 0.98) {
      state.rowsFirst = !state.rowsFirst;
    } else {
      const a = Math.floor(rand() * 4), b = Math.floor(rand() * 4);
      [state.blocks[a], state.blocks[b]] = [state.blocks[b], state.blocks[a]];
    }
    return state;
  }

  /**
   * @param {number[]} ratios  width / height of each photo
   * @param {{W,H,margin,gap,faces?:{x,y,w,h}[][],texts:{lines:{x,y,w,h}[],penalty?:number}[]}} options
   *   faces = optional, per photo: face boxes as fractions of the photo's size
   *   texts = the text box shapes to choose from, each as the boxes of its lines;
   *   penalty makes a shape less attractive (e.g. lines too long to read easily)
   * @param {number} seed  different seeds give different arrangements
   * @returns {{rects:{x,y,w,h}[], text:number}} one rectangle per photo, in the
   *   same order as ratios, and the index of the chosen text shape
   */
  function autoLayout(ratios, options, seed = 1) {
    const n = ratios.length;
    if (!n) return { rects: [], text: 0 };
    const p = TEXT_PADDING;
    const pages = options.texts.map(({ lines, penalty }) => Object.assign({}, options, {
      penalty,
      lines: lines.map(l => ({ x: l.x - p, y: l.y - p, w: l.w + 2 * p, h: l.h + 2 * p })),
    }));
    const score = (state, made) => cost(made, pages[state.text]);
    const rand = rng(seed);
    const steps = 6000 + 250 * Math.min(n, 30);
    let best = null, bestState = null, bestCost = Infinity;

    const faceCovered = () => !best || metrics(best.rects, pages[bestState.text]).faceCovered > 0;
    for (let run = 0; run < RESTARTS || (run < MAX_RESTARTS && faceCovered()); run++) {
      let state = { text: Math.floor(rand() * pages.length), rowsFirst: run % 2 === 0, scale: [1, 1, 1, 1], blocks: [null, null, null, null] };
      const order = ratios.map((_, i) => i);
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      order.forEach((i, at) => insertLeaf(state, at % 4, { i }, rand));
      let current = score(state, compose(state, ratios, options));

      for (let step = 0; step < steps; step++) {
        const heat = 0.6 * Math.pow(0.004, step / steps);
        const next = mutate(state, n, pages.length, rand);
        const made = compose(next, ratios, options);
        const c = score(next, made);
        if (c <= current || rand() < Math.exp((current - c) / heat)) {
          state = next;
          current = c;
          if (c < bestCost) { bestCost = c; best = made; bestState = next; }
        }
      }
    }
    // Prefer blocks that reach the margins exactly over ones that nearly do.
    for (let b = 0; best && b < 4; b++) {
      if (!bestState.blocks[b] || bestState.scale[b] === 1) continue;
      const next = Object.assign({}, bestState, { scale: bestState.scale.map((v, i) => i === b ? 1 : v) });
      const made = compose(next, ratios, options), c = score(next, made);
      if (c < bestCost + 0.08) { best = made; bestState = next; bestCost = c; }
    }
    // Only reachable if nothing fits at all (absurd margins): use a plain grid.
    if (!best) return { rects: grid(ratios, options), text: 0 };
    return { rects: Array.from(best.rects, r => ({ x: r.x, y: r.y, w: r.w, h: r.h })), text: bestState.text };
  }

  function grid(ratios, { W, H }) {
    const cols = Math.ceil(Math.sqrt(ratios.length));
    const rows = Math.ceil(ratios.length / cols);
    const cw = W / cols, ch = H / rows;
    return ratios.map((r, i) => {
      const w = Math.min(cw, ch * r) * 0.9, h = w / r;
      return { x: (i % cols + 0.5) * cw - w / 2, y: (Math.floor(i / cols) + 0.5) * ch - h / 2, w, h };
    });
  }

  root.AutoLayout = { autoLayout, metrics };
  if (typeof module !== 'undefined') module.exports = root.AutoLayout;
})(typeof globalThis !== 'undefined' ? globalThis : this);
