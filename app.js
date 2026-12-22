'use strict';

const $ = id => document.getElementById(id);
const MAX_PIXELS = 2600; // long edge; more than 300dpi at any size the page allows in practice

const DEFAULTS = {
  body: '',
  font: 'Playfair Display', align: 'center', color: '#1b1b1b',
  bodySize: 14, textWidth: 52, autoWidth: true,
  glowSize: 1.6, glowBlur: 1.2,
  orientation: 'portrait', margin: 0, gap: 3,
  auto: true, seed: 1,
};

let settings = { ...DEFAULTS };
let photos = [];        // {id, url, ratio, faces, x, y, w} in mm; array order is stacking order
let selectedId = null;
const history = [];     // earlier {photos, textWidth}, for Undo

const pageSize = () => settings.orientation === 'portrait' ? { W: 210, H: 297 } : { W: 297, H: 210 };
const mmPerPixel = () => pageSize().W / $('sheet').getBoundingClientRect().width;
const say = message => { $('status').textContent = message; };

/* ---------- saving (IndexedDB, this browser only) ---------- */

const db = new Promise((resolve, reject) => {
  const open = indexedDB.open('annual-update', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('kv');
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});

async function store(work, mode = 'readwrite') {
  const tx = (await db).transaction('kv', mode);
  const request = work(tx.objectStore('kv'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request && request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

const saveFailed = () => say('This browser could not save your page, so print it before closing the tab.');

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const placed = photos.map(({ id, ratio, faces, x, y, w }) => ({ id, ratio, faces, x, y, w }));
    store(kv => kv.put({ settings, photos: placed }, 'doc')).catch(saveFailed);
  }, 300);
}

async function load() {
  const doc = await store(kv => kv.get('doc'), 'readonly');
  if (!doc) return;
  const { heading, headingSize, ...saved } = doc.settings;
  settings = { ...DEFAULTS, ...saved };
  // Pages saved when there was a separate heading: keep it if it was customised.
  if (heading && !/^\d{4}$/.test(heading)) settings.body = `${heading}\n\n${settings.body}`.trim();
  for (const p of doc.photos) {
    const saved = await store(kv => kv.get(p.id), 'readonly');
    if (saved) photos.push({ ...p, url: URL.createObjectURL(new Blob([saved.data], { type: saved.type })) });
  }
  // Removed photos are kept until the next visit so that Undo works.
  const keep = new Set(['doc', ...photos.map(p => p.id)]);
  const keys = await store(kv => kv.getAllKeys(), 'readonly');
  await store(kv => { keys.filter(k => !keep.has(k)).forEach(k => kv.delete(k)); });
}

/* ---------- drawing ---------- */

const pageRule = document.head.appendChild(document.createElement('style'));

function renderSettings() {
  const s = settings, { W, H } = pageSize();
  const vars = {
    '--w': W + 'mm', '--h': H + 'mm',
    '--font': `"${s.font}"`, '--align': s.align, '--text-color': s.color,
    '--body-size': s.bodySize + 'pt',
    '--text-width': s.textWidth + '%',
    '--glow-size': s.glowSize + 'mm', '--glow-blur': s.glowBlur + 'mm',
  };
  for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
  pageRule.textContent = `@page { size: A4 ${s.orientation}; margin: 0; }`;
  document.querySelectorAll('#text .copy').forEach(el => { el.textContent = s.body; });

  for (const input of document.querySelectorAll('[data-set]')) {
    const value = s[input.dataset.set];
    if (input.type === 'checkbox') input.checked = value;
    else if (input.value !== String(value)) input.value = value;
    const out = input.parentElement.querySelector('output');
    if (out) out.textContent = value + (input.dataset.unit === '%' ? '%' : ' ' + input.dataset.unit);
  }
  fit();
}

// zoom 1 = the whole sheet fits; x and y move it from the centre, in screen pixels.
const view = { zoom: 1, x: 0, y: 0 };

function fit() {
  const desk = $('desk'), { W, H } = pageSize(), mm = 96 / 25.4;
  const fitted = Math.min((desk.clientWidth - 48) / (W * mm), (desk.clientHeight - 48) / (H * mm));
  const scale = Math.max(0.1, fitted) * view.zoom;
  // Always leave some of the sheet in view.
  const limit = (sheet, room) => Math.max(0, (sheet * mm * scale + room) / 2 - 80);
  const clamp = (v, most) => Math.min(most, Math.max(-most, v));
  view.x = clamp(view.x, limit(W, desk.clientWidth));
  view.y = clamp(view.y, limit(H, desk.clientHeight));
  const root = document.documentElement.style;
  root.setProperty('--scale', scale);
  root.setProperty('--pan-x', view.x + 'px');
  root.setProperty('--pan-y', view.y + 'px');
  $('zoom-level').textContent = Math.round(view.zoom * 100) + '%';
}

// Zooms while keeping the point under (clientX, clientY) still.
function zoomBy(factor, clientX, clientY) {
  const box = $('desk').getBoundingClientRect();
  const px = clientX === undefined ? 0 : clientX - box.left - box.width / 2;
  const py = clientY === undefined ? 0 : clientY - box.top - box.height / 2;
  const zoom = Math.min(8, Math.max(0.3, view.zoom * factor)), ratio = zoom / view.zoom;
  view.x = px - (px - view.x) * ratio;
  view.y = py - (py - view.y) * ratio;
  view.zoom = zoom;
  fit();
}

const elements = new Map(); // photo id -> element, reused so images are not decoded again

function renderPhotos() {
  for (const [id, el] of elements) {
    if (!photos.some(p => p.id === id)) { el.remove(); elements.delete(id); }
  }
  photos.forEach((p, i) => {
    let el = elements.get(p.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'photo';
      el.tabIndex = 0;
      el.dataset.id = p.id;
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', 'Photo. Arrow keys move, plus and minus resize, Delete removes.');
      const img = new Image();
      img.src = p.url;
      img.alt = '';
      el.append(img);
      elements.set(p.id, el);
      $('photos').append(el);
    }
    Object.assign(el.style, {
      left: p.x + 'mm', top: p.y + 'mm', width: p.w + 'mm', height: p.w / p.ratio + 'mm', zIndex: i,
    });
    el.classList.toggle('selected', p.id === selectedId);
  });
  $('empty').hidden = photos.length > 0;
  $('arrange').disabled = !photos.length;
  const chosen = find(selectedId);
  $('selected').hidden = $('grip').hidden = !chosen;
  if (chosen) {
    // Stays reachable even when the photo's corner is off the page.
    const { W, H } = pageSize();
    $('grip').style.left = Math.min(W, chosen.x + chosen.w) + 'mm';
    $('grip').style.top = Math.min(H, chosen.y + chosen.w / chosen.ratio) + 'mm';
  }
  $('undo').disabled = !history.length;
}

/* ---------- layout ---------- */

// Boxes around each rendered line, so photos can tuck in beside short lines.
function textLines() {
  const sheet = $('sheet').getBoundingClientRect(), mm = mmPerPixel();
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('.ink'));
  return [...range.getClientRects()].filter(r => r.width > 1).map(r => ({
    x: (r.left - sheet.left) * mm, y: (r.top - sheet.top) * mm, w: r.width * mm, h: r.height * mm,
  }));
}

const offPage = lines => {
  const { W, H } = pageSize();
  return lines.some(l => l.y < 0 || l.y + l.h > H || l.x < 0 || l.x + l.w > W);
};

// Wraps the text at a range of widths and measures each result. The height
// follows from the width, because the text size is the user's choice.
function textShapes() {
  if (!settings.autoWidth || !settings.body.trim()) return [{ width: settings.textWidth, lines: textLines() }];
  const root = document.documentElement.style;
  const letter = settings.bodySize * 0.353 * 0.47; // rough average letter width, mm
  const shapes = [], seen = new Set();
  for (let width = 28; width <= 88; width += 3) {
    root.setProperty('--text-width', width + '%');
    const lines = textLines();
    const longest = Math.max(...lines.map(l => l.w));
    const key = lines.length + ':' + longest.toFixed(1);
    if (seen.has(key) || offPage(lines)) continue;
    seen.add(key);
    // Very short or very long lines are tiring to read.
    const letters = longest / letter;
    let penalty = lines.length < 2 ? 0 : 0.03 * Math.max(0, 28 - letters) + 0.01 * Math.max(0, letters - 80);
    // Text running right up to the top and bottom looks cramped and leaves no room for photos there.
    penalty += 0.03 * Math.max(0, 15 - Math.min(...lines.map(l => l.y)));
    shapes.push({ width, lines, penalty });
  }
  root.setProperty('--text-width', settings.textWidth + '%');
  return shapes.length ? shapes : [{ width: settings.textWidth, lines: textLines() }];
}

function arrange() {
  const { margin, gap, seed } = settings;
  const texts = textShapes();
  const { rects, text } = AutoLayout.autoLayout(photos.map(p => p.ratio), { ...pageSize(), margin, gap, texts, faces: photos.map(p => p.faces) }, seed);
  settings.textWidth = texts[text].width;
  renderSettings();
  photos = photos.map((p, i) => ({ ...p, x: rects[i].x, y: rects[i].y, w: rects[i].w }));
}

// Is any face behind the text, or behind a photo stacked above its own?
function faceHidden() {
  const covers = (o, x, y, w, h) =>
    Math.min(x + w, o.x + o.w) - Math.max(x, o.x) > w * 0.1 && Math.min(y + h, o.y + o.h) - Math.max(y, o.y) > h * 0.1;
  const lines = textLines();
  return photos.some((p, i) => (p.faces || []).some(f => {
    const h = p.w / p.ratio;
    const face = [p.x + f.x * p.w, p.y + f.y * h, f.w * p.w, f.h * h];
    return lines.some(l => covers(l, ...face)) ||
      photos.slice(i + 1).some(o => covers({ ...o, h: o.w / o.ratio }, ...face));
  }));
}

function checkPage() {
  say(offPage(textLines()) ? 'The text runs off the page. Make it smaller or wider.'
    : faceHidden() ? 'A face is partly covered. Move that photo, press Auto layout, or make the text smaller.' : '');
}

const remember = () => {
  history.push({ photos: photos.map(p => ({ ...p })), textWidth: settings.textWidth });
  if (history.length > 50) history.shift();
};

let arrangeTimer;
function changed({ relayout = false } = {}) {
  renderPhotos();
  checkPage();
  save();
  clearTimeout(arrangeTimer);
  if (relayout && settings.auto && photos.length) {
    arrangeTimer = setTimeout(() => { arrange(); renderPhotos(); checkPage(); save(); }, 150);
  }
}

// Moving a photo by hand turns automatic rearranging off, so it is not undone.
function manual() {
  clearTimeout(arrangeTimer);
  settings.auto = false;
  document.querySelector('[data-set=auto]').checked = false;
}

/* ---------- adding photos ---------- */

async function readPhoto(file) {
  const bitmap = await createImageBitmap(file); // applies the camera's rotation
  let { width, height } = bitmap;
  let blob = file;
  const shrink = MAX_PIXELS / Math.max(width, height);
  if (shrink < 1) {
    const canvas = document.createElement('canvas');
    canvas.width = width = Math.round(width * shrink);
    canvas.height = height = Math.round(height * shrink);
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    const type = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    blob = await new Promise(done => canvas.toBlob(done, type, 0.92)) || file;
  }
  bitmap.close();
  // Bytes rather than a Blob, because Safari cannot always store Blobs.
  const saved = { type: blob.type, data: await blob.arrayBuffer() };
  return { saved, id: crypto.randomUUID(), url: URL.createObjectURL(blob), ratio: width / height };
}

const NO_FACES = 'Face detection could not run, so check that no faces are covered.';

// Photos saved before face detection existed, or while it could not load.
async function findMissingFaces() {
  for (const { id, url } of photos.filter(p => !p.faces)) {
    try {
      const faces = await findFaces(await (await fetch(url)).blob());
      const p = find(id);
      if (p) p.faces = faces;
    } catch { say(NO_FACES); return; }
  }
  checkPage();
  save();
}

async function addFiles(files) {
  files = [...files];
  if (!files.length) return;
  const added = [], failed = [];
  let noFaces = false;
  for (const file of files) {
    say(`Adding photo ${added.length + failed.length + 1} of ${files.length}…`);
    let photo;
    try { photo = await readPhoto(file); } catch { failed.push(file.name); continue; }
    added.push(photo);
    try { photo.faces = await findFaces(file); } catch { noFaces = true; }
  }
  let unsaved = false;
  if (added.length) {
    remember();
    const { W, H } = pageSize();
    added.forEach((p, i) => {
      p.w = Math.min(60, 60 * p.ratio);
      p.x = W / 2 - p.w / 2 + (i % 8) * 5 - 18;
      p.y = H / 2 - p.w / p.ratio / 2 + (i % 8) * 5 - 18;
    });
    photos = [...photos, ...added.map(({ saved, ...p }) => p)];
    if (settings.auto) arrange();
    try { await store(kv => { added.forEach(p => kv.put(p.saved, p.id)); }); } catch { unsaved = true; }
  }
  changed();
  if (failed.length) say(`Could not open ${failed.join(', ')}. Convert to JPEG or PNG and try again.`);
  else if (unsaved) saveFailed();
  else if (noFaces) say(NO_FACES);
}

$('add').onclick = () => $('file').click();
$('file').onchange = event => { addFiles(event.target.files); event.target.value = ''; };

addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  $('desk').classList.add('dropping');
});
addEventListener('dragleave', event => { if (!event.relatedTarget) $('desk').classList.remove('dropping'); });
addEventListener('drop', event => {
  $('desk').classList.remove('dropping');
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  addFiles(event.dataTransfer.files);
});
addEventListener('paste', event => { if (event.clipboardData.files.length) addFiles(event.clipboardData.files); });

/* ---------- moving around the desk ---------- */

let spaceHeld = false;
const touches = new Map(); // pointer id -> last position, for pinching
const pinching = () => touches.size > 1;

function pan(event) {
  event.preventDefault();
  if (document.activeElement) document.activeElement.blur(); // preventDefault stops this happening by itself
  const desk = $('desk');
  let { clientX, clientY } = event;
  desk.setPointerCapture(event.pointerId);
  desk.classList.add('panning');
  const move = e => {
    if (e.pointerId !== event.pointerId) return;
    if (!pinching()) {
      view.x += e.clientX - clientX;
      view.y += e.clientY - clientY;
      fit();
    }
    ({ clientX, clientY } = e);
  };
  const end = e => {
    if (e.pointerId !== event.pointerId) return;
    desk.classList.remove('panning');
    desk.removeEventListener('pointermove', move);
    desk.removeEventListener('pointerup', end);
    desk.removeEventListener('pointercancel', end);
  };
  desk.addEventListener('pointermove', move);
  desk.addEventListener('pointerup', end);
  desk.addEventListener('pointercancel', end);
}

// Capture phase, so these run before the handlers for panning and photos.
$('desk').addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch') touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
}, true);
$('desk').addEventListener('pointermove', e => {
  if (!touches.has(e.pointerId)) return;
  const middle = ([a, b]) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(a.x - b.x, a.y - b.y) });
  const before = pinching() && middle([...touches.values()]);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!before) return;
  const after = middle([...touches.values()]);
  view.x += after.x - before.x;
  view.y += after.y - before.y;
  zoomBy(after.spread / Math.max(1, before.spread), after.x, after.y);
}, true);
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, e => touches.delete(e.pointerId), true);

$('desk').addEventListener('wheel', event => {
  event.preventDefault();
  const pixels = event.deltaY * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1);
  // Trackpad pinches arrive as ctrl+wheel with much smaller steps.
  const speed = event.ctrlKey && Math.abs(pixels) < 50 ? 0.01 : 0.0015;
  zoomBy(Math.exp(-Math.max(-200, Math.min(200, pixels)) * speed), event.clientX, event.clientY);
}, { passive: false });

addEventListener('keydown', event => {
  if (event.key !== ' ' || event.target.closest('input, textarea, select, button')) return;
  event.preventDefault();
  spaceHeld = true;
});
addEventListener('keyup', event => { if (event.key === ' ') spaceHeld = false; });
addEventListener('blur', () => { spaceHeld = false; });

$('zoom-in').onclick = () => zoomBy(1.25);
$('zoom-out').onclick = () => zoomBy(0.8);
$('zoom-fit').onclick = () => { Object.assign(view, { zoom: 1, x: 0, y: 0 }); fit(); };

/* ---------- sidebar width ---------- */

const PANEL_WIDTH = 380;

function setPanelWidth(width) {
  width = Math.round(Math.max(280, Math.min(innerWidth * 0.7, width)));
  document.documentElement.style.setProperty('--panel-width', width + 'px');
}

function rememberPanelWidth() {
  try { localStorage.setItem('annual-update-panel', $('panel').offsetWidth); } catch { /* not remembered */ }
}
try { setPanelWidth(Number(localStorage.getItem('annual-update-panel')) || PANEL_WIDTH); } catch { /* default */ }

$('splitter').addEventListener('pointerdown', event => {
  if (event.button) return;
  event.preventDefault();
  const bar = event.currentTarget, start = $('panel').offsetWidth;
  bar.setPointerCapture(event.pointerId);
  bar.classList.add('dragging');
  bar.onpointermove = e => setPanelWidth(start + event.clientX - e.clientX);
  bar.onpointerup = bar.onpointercancel = () => {
    bar.classList.remove('dragging');
    bar.onpointermove = bar.onpointerup = bar.onpointercancel = null;
    rememberPanelWidth();
  };
});
$('splitter').ondblclick = () => { setPanelWidth(PANEL_WIDTH); rememberPanelWidth(); };
$('splitter').onkeydown = event => {
  const step = { ArrowLeft: 20, ArrowRight: -20 }[event.key];
  if (!step) return;
  event.preventDefault();
  event.stopPropagation(); // arrow keys also move the selected photo
  setPanelWidth($('panel').offsetWidth + step);
  rememberPanelWidth();
};

/* ---------- moving and resizing by hand ---------- */

const find = id => photos.find(p => p.id === id);

function select(id) {
  selectedId = id;
  renderPhotos();
}

function resize(p, w) {
  p.w = Math.min(400, Math.max(10, w));
}

$('desk').addEventListener('pointerdown', event => {
  if (event.target.closest('#zoom') || pinching()) return;
  if (event.button === 1 || spaceHeld) { pan(event); return; }
  const resizing = event.target === $('grip');
  const el = resizing ? event.target : event.target.closest('.photo');
  if (event.button) return;
  if (!el) { select(null); pan(event); return; }
  const p = find(resizing ? selectedId : el.dataset.id), start = { ...p }, mm = mmPerPixel();
  let moved = false;
  select(p.id);
  el.setPointerCapture(event.pointerId);

  const move = e => {
    if (pinching()) return;
    const dx = (e.clientX - event.clientX) * mm, dy = (e.clientY - event.clientY) * mm;
    if (!moved) {
      if (Math.hypot(dx, dy) < 1) return;
      moved = true;
      remember();
      manual();
    }
    if (resizing) {
      resize(p, start.w + (dx + dy * p.ratio) / 2);
    } else {
      // Keep the photo's centre on the sheet so it can always be grabbed again.
      const { W, H } = pageSize(), h = p.w / p.ratio;
      p.x = Math.min(W - p.w / 2, Math.max(-p.w / 2, start.x + dx));
      p.y = Math.min(H - h / 2, Math.max(-h / 2, start.y + dy));
    }
    renderPhotos();
  };
  const end = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', end);
    el.removeEventListener('pointercancel', end);
    if (moved) changed();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
});

function removeSelected() {
  if (!find(selectedId)) return;
  remember();
  photos = photos.filter(p => p.id !== selectedId);
  selectedId = null;
  changed({ relayout: true });
}

function restack(toFront) {
  const p = find(selectedId);
  if (!p) return;
  remember();
  const rest = photos.filter(o => o !== p);
  photos = toFront ? [...rest, p] : [p, ...rest];
  changed();
}

$('front').onclick = () => restack(true);
$('back').onclick = () => restack(false);
$('remove').onclick = removeSelected;

$('photos').addEventListener('focusin', event => {
  const el = event.target.closest('.photo');
  if (el && el.dataset.id !== selectedId) select(el.dataset.id);
});

addEventListener('keydown', event => {
  if (event.target.closest('input, textarea, select')) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'z') { event.preventDefault(); undo(); return; }
  const p = find(selectedId);
  if (!p || event.ctrlKey || event.metaKey || event.altKey) return;
  const step = event.shiftKey ? 5 : 1;
  const edit = {
    ArrowLeft: () => { p.x -= step; }, ArrowRight: () => { p.x += step; },
    ArrowUp: () => { p.y -= step; }, ArrowDown: () => { p.y += step; },
    '+': () => resize(p, p.w + 2), '=': () => resize(p, p.w + 2), '-': () => resize(p, p.w - 2),
  }[event.key];
  if (edit) {
    event.preventDefault();
    if (!event.repeat) remember();
    manual();
    edit();
    changed();
  } else if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    removeSelected();
  } else if (event.key === 'Escape') {
    select(null);
  }
});

/* ---------- panel ---------- */

$('panel').addEventListener('input', async event => {
  const key = event.target.dataset.set;
  if (!key) return;
  const { type, value, checked } = event.target;
  settings[key] = type === 'checkbox' ? checked : type === 'range' ? Number(value) : value;
  if (key === 'textWidth') settings.autoWidth = false; // the user has picked a width
  renderSettings();
  if (key === 'font') await loadFont();
  changed({ relayout: !['color', 'glowSize', 'glowBlur'].includes(key) });
});

$('arrange').onclick = () => {
  remember();
  settings.seed++;
  arrange();
  changed();
};

function undo() {
  if (!history.length) return;
  const before = history.pop();
  photos = before.photos;
  settings.textWidth = before.textWidth;
  renderSettings();
  manual();
  changed();
}
$('undo').onclick = undo;

$('reset').onclick = async () => {
  if (!confirm('Remove all photos and text and start again? This cannot be undone.')) return;
  clearTimeout(saveTimer);
  clearTimeout(arrangeTimer);
  photos.forEach(p => URL.revokeObjectURL(p.url));
  photos = [];
  history.length = 0;
  selectedId = null;
  settings = { ...DEFAULTS };
  renderSettings();
  try { await store(kv => kv.clear()); } catch { /* nothing was saved */ }
  changed();
};

$('print').onclick = () => print();

/* ---------- start ---------- */

// Measuring text before its font arrives would give the wrong line boxes.
const loadFont = () => document.fonts.load(`500 20px "${settings.font}"`).catch(() => {});

(async () => {
  try { await load(); } catch { saveFailed(); }
  renderSettings();
  renderPhotos();
  new ResizeObserver(fit).observe($('desk'));
  await loadFont();
  checkPage();
  if (photos.some(p => !p.faces)) await findMissingFaces();
})();
