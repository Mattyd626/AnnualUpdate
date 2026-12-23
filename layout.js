/*
 * Auto layout. Pure geometry, no DOM; all units are millimetres.
 *
 * Photos are never cropped. Two kinds of arrangement are searched with simulated
 * annealing, and the one with the lowest cost() wins:
 *
 *  - Frame (preferred): photos line the edges of the page, each with its own size,
 *    spaced evenly along their side. They may tuck under the text a little.
 *  - Grid: photos form up to four blocks around the text. Each block is a "slicing
 *    tree": pairs of photos/groups side by side or stacked, so edges line up. This
 *    suits many photos with little text, where a frame would leave a hole.
 *
 * cost() weighs text over photos (above all over faces), balance about the page
 * centre, unused space, bare page edges, and photo sizes that do not match their
 * importance (photos with more faces should be larger). The caller can offer several
 * shapes for the text box; the search picks one along with the arrangement.
 */
(function (root) {
  'use strict';

  const TOP = 0, BOTTOM = 1, LEFT = 2, RIGHT = 3;
  const RESTARTS = 6;
  const MAX_RESTARTS = 14; // when text is still too close to a face
  const FRAME_BONUS = 1; // how much worse a frame may score and still be chosen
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
    return { rects, clash: blockClash(blocks, page) };
  }

  /* ---------- the frame arrangement ---------- */

  // state.sides lists the photos along each edge, state.size is the square root
  // of each photo's area. The primary pair of sides owns the page corners.
  function composeFrame(state, ratios, page) {
    const { W, H, margin: m, gap } = page;
    const rects = [];
    const upright = state.columnsFirst;
    // Work in (along, across) coordinates so one routine serves both directions.
    const line = (ids, along, start, end, depthEnd, atFarEdge, spread) => {
      if (!ids.length) return true;
      const boxes = ids.map(i => {
        const w = state.size[i] * Math.sqrt(ratios[i]), h = w / ratios[i];
        return { i, w, h };
      });
      const room = end - start - gap * (ids.length - 1 + (spread ? 2 : 0));
      const total = boxes.reduce((sum, b) => sum + (along === 'y' ? b.h : b.w), 0);
      const deepest = Math.max(...boxes.map(b => along === 'y' ? b.w : b.h));
      const shrink = Math.min(1, room / total, (depthEnd - 2 * m) / deepest);
      if (!(shrink > 0)) return false;
      const spare = room - total * shrink;
      // Primary sides reach both corners; secondary ones float between them.
      const slots = spread ? ids.length + 1 : ids.length - 1;
      let at = start + (spread ? gap + spare / slots : slots ? 0 : spare / 2);
      for (const b of boxes) {
        const w = b.w * shrink, h = b.h * shrink;
        if (Math.min(w, h) < 12) return false;
        rects[b.i] = along === 'y'
          ? { x: atFarEdge ? W - m - w : m, y: at, w, h }
          : { x: at, y: atFarEdge ? H - m - h : m, w, h };
        at += (along === 'y' ? h : w) + gap + (slots ? spare / slots : 0);
      }
      return true;
    };

    const [first, second] = upright ? [[LEFT, RIGHT], [TOP, BOTTOM]] : [[TOP, BOTTOM], [LEFT, RIGHT]];
    const along = upright ? 'y' : 'x', other = upright ? 'x' : 'y';
    const length = upright ? H : W, depth = upright ? W : H;
    const size = upright ? 'w' : 'h', span = upright ? 'h' : 'w';
    for (const side of first) {
      if (!line(state.sides[side], along, m, length - m, depth, side === first[1], false)) return null;
    }
    for (const side of second) {
      const ids = state.sides[side];
      if (!ids.length) continue;
      const far = side === second[1];
      const reach = Math.max(...ids.map(i => upright
        ? state.size[i] / Math.sqrt(ratios[i]) : state.size[i] * Math.sqrt(ratios[i])));
      const near = r => far ? r[along] + r[span] > length - m - reach - gap : r[along] < m + reach + gap;
      let start = m - gap, end = depth - m + gap;
      for (const i of state.sides[first[0]]) if (near(rects[i])) start = Math.max(start, rects[i][other] + rects[i][size]);
      for (const i of state.sides[first[1]]) if (near(rects[i])) end = Math.min(end, rects[i][other]);
      if (!line(ids, other, start, end, length, far, true)) return null;
    }
    let clash = 0;
    for (const [a, b] of [first, second]) {
      for (const i of state.sides[a]) for (const j of state.sides[b]) clash += tooClose(rects[i], rects[j], gap);
    }
    return { rects, clash };
  }

  function mutateFrame(old, n, shapes, rand) {
    const state = { text: old.text, columnsFirst: old.columnsFirst, size: old.size.slice(), sides: old.sides.map(s => s.slice()) };
    if (shapes > 1 && rand() < 0.08) {
      state.text = Math.floor(rand() * shapes);
      if (rand() < 0.5) return state;
    }
    const pick = rand(), i = Math.floor(rand() * n);
    const locate = p => { const s = state.sides.findIndex(x => x.includes(p)); return [s, state.sides[s].indexOf(p)]; };
    if (pick < 0.55) {
      state.size[i] *= Math.exp((rand() - 0.5) * (rand() < 0.5 ? 0.15 : 0.6));
    } else if (pick < 0.6) {
      const f = Math.exp((rand() - 0.5) * 0.3);
      state.size = state.size.map(v => v * f);
    } else if (pick < 0.78) {
      const j = Math.floor(rand() * n), [a, x] = locate(i), [b, y] = locate(j);
      state.sides[a][x] = j;
      state.sides[b][y] = i;
    } else if (pick < 0.98) {
      const [a, x] = locate(i);
      state.sides[a].splice(x, 1);
      const to = state.sides[Math.floor(rand() * 4)];
      to.splice(Math.floor(rand() * (to.length + 1)), 0, i);
    } else {
      state.columnsFirst = !state.columnsFirst;
    }
    return state;
  }

  /* ---------- scoring ---------- */

  // How much of the page a photo deserves: more faces need more room to be seen.
  const importance = faces => Math.min(3.5, Math.sqrt(1 + (faces ? faces.length : 0)));

  const intersection = (a, b) =>
    Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

  // Sum of squared gaps along one page edge: many small gaps are far better than
  // one long bare stretch.
  function bareness(spans, length) {
    spans.sort((a, b) => a[0] - b[0]);
    let at = 0, sum = 0;
    for (const [from, to] of spans) {
      if (from > at) sum += (from - at) ** 2;
      if (to > at) at = to;
    }
    return sum + Math.max(0, length - at) ** 2;
  }

  function metrics(rects, page) {
    const { W, H, lines } = page;
    const textArea = lines.reduce((sum, l) => sum + l.w * l.h, 0);
    const m = (page.margin || 0) + 0.5;
    const edges = [[], [], [], []];
    const words = page.words || lines; // the text with its white glow
    const space = page.headMargin || 0;
    let faceCovered = 0, headCrowded = 0;
    let area = 0, mx = 0, my = 0, covered = 0, worst = 0, logs = 0, logs2 = 0, least = Infinity;
    rects.forEach((r, i) => {
      const a = r.w * r.h;
      if (r.y < m) edges[TOP].push([r.x, r.x + r.w]);
      if (r.y + r.h > H - m) edges[BOTTOM].push([r.x, r.x + r.w]);
      if (r.x < m) edges[LEFT].push([r.y, r.y + r.h]);
      if (r.x + r.w > W - m) edges[RIGHT].push([r.y, r.y + r.h]);
      let hit = 0;
      for (const l of lines) hit += intersection(r, l);
      area += a;
      mx += a * (r.x + r.w / 2);
      my += a * (r.y + r.h / 2);
      if (hit && page.faces) {
        for (const f of page.faces[i] || []) {
          const face = { x: r.x + f.x * r.w, y: r.y + f.y * r.h, w: f.w * r.w, h: f.h * r.h };
          const x = Math.max(r.x, face.x - space), y = Math.max(r.y, face.y - space);
          const zone = {
            x, y,
            w: Math.min(r.x + r.w, face.x + face.w + space) - x,
            h: Math.min(r.y + r.h, face.y + face.h + space) - y,
          };
          let over = 0, near = 0;
          for (const l of words) { over += intersection(face, l); near += intersection(zone, l); }
          faceCovered += Math.min(1, over / (face.w * face.h));
          headCrowded += Math.min(1, near / (zone.w * zone.h));
        }
      }
      covered += hit;
      worst = Math.max(worst, hit / a);
      const lg = Math.log(a / (page.weights ? page.weights[i] : 1));
      logs += lg;
      logs2 += lg * lg;
      least = Math.min(least, lg);
    });
    const n = rects.length;
    return {
      faceCovered, // total over all faces, 1 = one face fully hidden
      bareEdge: edges.reduce((sum, e, side) => sum + bareness(e, side < LEFT ? W : H), 0) / Math.max(W, H) ** 2,
      headCrowded, // the same for the faces plus the space wanted around them
      textOverlap: textArea ? covered / textArea : 0,
      photoCovered: covered / area,
      worstCovered: worst,
      offX: Math.abs(mx / area / W - 0.5),
      offY: Math.abs(my / area / H - 0.5),
      // Photo behind the text still makes the visible part larger, so it half counts.
      fill: (area - covered / 2) / Math.max(W * H - textArea, W * H * 0.2),
      runt: Math.max(0, logs / n - least - 0.5), // how far the smallest falls short of its share
      unevenness: Math.max(0, logs2 / n - (logs / n) ** 2),
    };
  }

  // Overlap between two boxes, counting anything closer than the gap.
  function tooClose(a, b, gap) {
    const g = Math.max(0, gap - 0.01);
    return intersection({ x: a.x - g, y: a.y - g, w: a.w + 2 * g, h: a.h + 2 * g }, b);
  }

  function blockClash(blocks, page) {
    const m = page.margin;
    const inner = { x: m, y: m, w: page.W - 2 * m, h: page.H - 2 * m };
    let clash = 0;
    blocks.forEach((b, i) => {
      clash += b.w * b.h - intersection(b, inner);
      for (let j = 0; j < i; j++) clash += tooClose(b, blocks[j], page.gap);
    });
    return clash;
  }

  function cost(made, page) {
    if (!made) return 5000;
    const m = metrics(made.rects, page);
    // Leaving the page or overlapping must cost more than anything it could gain.
    return (made.clash > 0.5 ? 1000 + 100 * made.clash / (page.W * page.H) : 0) +
      (m.faceCovered > 0 ? 0.5 + 6 * m.faceCovered : 0) +
      (m.headCrowded > 0 ? 0.5 + 6 * m.headCrowded : 0) +
      // A sliver under the text is fine; a photo mostly hidden is not.
      0.6 * m.photoCovered + 5 * m.worstCovered ** 2 +
      10 * (m.offX + m.offY) +
      5 * (1 - m.fill) +
      3 * m.bareEdge +
      4 * m.runt ** 2 +
      1.2 * m.unevenness + (page.penalty || 0);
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
   *   glow = optional, how far the white glow reaches beyond the text
   *   headMargin = optional, how far that glow should stay from faces inside a photo
   *   texts = the text box shapes to choose from, each as the boxes of its lines;
   *   penalty makes a shape less attractive (e.g. lines too long to read easily)
   * @param {number} seed  different seeds give different arrangements
   * @returns {{rects:{x,y,w,h}[], text:number, kind:string}} one rectangle per photo, in the
   *   same order as ratios, and the index of the chosen text shape
   */
  function autoLayout(ratios, options, seed = 1) {
    const n = ratios.length;
    if (!n) return { rects: [], text: 0 };
    const glow = options.glow || 0;
    const grow = (lines, by) => lines.map(l => ({ x: l.x - by, y: l.y - by, w: l.w + 2 * by, h: l.h + 2 * by }));
    const weights = ratios.map((_, i) => importance(options.faces && options.faces[i]));
    const pages = options.texts.map(({ lines, penalty }) => Object.assign({}, options, {
      penalty,
      weights,
      words: grow(lines, glow),
      lines: grow(lines, Math.max(TEXT_PADDING, glow)),
    }));
    const score = (state, made) => cost(made, pages[state.text]);
    const rand = rng(seed);
    const order = ratios.map((_, i) => i);
    const shuffle = () => {
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    };
    const anyText = () => Math.floor(rand() * pages.length);

    const frame = search(run => {
      shuffle();
      const sides = [[], [], [], []];
      const favoured = options.H >= options.W ? [LEFT, RIGHT, LEFT, RIGHT, TOP, BOTTOM] : [TOP, BOTTOM, LEFT, RIGHT];
      order.forEach((i, at) => sides[favoured[at % favoured.length]].push(i));
      const size = Math.sqrt(options.W * options.H * 0.4 / n);
      const average = weights.reduce((sum, v) => sum + v, 0) / n;
      return { text: anyText(), columnsFirst: run % 3 < 2 === options.H >= options.W, sides, size: weights.map(v => size * Math.sqrt(v / average)) };
    }, mutateFrame, composeFrame, MAX_RESTARTS);

    const blocks = search(run => {
      shuffle();
      const state = { text: anyText(), rowsFirst: run % 2 === 0, scale: [1, 1, 1, 1], blocks: [null, null, null, null] };
      order.forEach((i, at) => insertLeaf(state, at % 4, { i }, rand));
      return state;
    }, mutate, compose, RESTARTS);
    // Prefer blocks that reach the margins exactly over ones that nearly do.
    for (let b = 0; blocks.made && b < 4; b++) {
      if (!blocks.state.blocks[b] || blocks.state.scale[b] === 1) continue;
      const state = Object.assign({}, blocks.state, { scale: blocks.state.scale.map((v, i) => i === b ? 1 : v) });
      const made = compose(state, ratios, options), c = cost(made, pages[state.text]);
      if (c < blocks.cost + 0.08) Object.assign(blocks, { made, state, cost: c });
    }

    function search(start, change, build, most) {
      const best = { made: null, state: null, cost: Infinity };
      const steps = 6000 + 250 * Math.min(n, 30);
      const crowded = () => !best.made || metrics(best.made.rects, pages[best.state.text]).headCrowded > 0;
      for (let run = 0; run < RESTARTS || (run < most && crowded()); run++) {
        let state = start(run);
        let current = cost(build(state, ratios, options), pages[state.text]);
        for (let step = 0; step < steps; step++) {
          const heat = 0.6 * Math.pow(0.004, step / steps);
          const next = change(state, n, pages.length, rand);
          const made = build(next, ratios, options);
          const c = cost(made, pages[next.text]);
          if (c <= current || rand() < Math.exp((current - c) / heat)) {
            state = next;
            current = c;
            if (made && c < best.cost) Object.assign(best, { made, state, cost: c });
          }
        }
      }
      return best;
    }

    const best = frame.cost < blocks.cost + FRAME_BONUS ? frame : blocks;
    // Only reachable if nothing fits at all (absurd margins): use a plain grid.
    if (!best.made) return { rects: grid(ratios, options), text: 0, kind: 'fallback' };
    return {
      rects: Array.from(best.made.rects, r => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
      text: best.state.text,
      kind: best === frame ? 'frame' : 'grid',
    };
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
  // app.js also loads this file as a worker, to search without freezing the page.
  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = event => root.postMessage(autoLayout(...event.data));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
