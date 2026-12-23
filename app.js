'use strict';

const $ = id => document.getElementById(id);
const MAX_PIXELS = 2600; // long edge; more than 300dpi at any size the page allows in practice

const DEFAULTS = {
  body: '',
  font: 'Playfair Display', align: 'center', color: '#1b1b1b',
  bodySize: 14, textWidth: 52, autoWidth: true,
  glowSize: 1.6, glowBlur: 1.2,
  orientation: 'portrait', margin: 0, gap: 3, headMargin: 2,
  auto: true, seed: 1,
};

let settings = { ...DEFAULTS };
let photos = [];        // {id, url, ratio, faces, x, y, w} in mm; array order is stacking order
let selectedId = null;
const history = [];     // earlier {photos, textWidth}, for Undo

const pageSize = () => settings.orientation === 'portrait' ? { W: 210, H: 297 } : { W: 297, H: 210 };
const mmPerPixel = () => pageSize().W / $('sheet').getBoundingClientRect().width;
const say = message => { $('status').textContent = message; };
// Safari drops a click if the button's label is replaced during the press, even
// with the same words, so leave unchanged labels alone.
const setLabel = (button, text) => { if (button.textContent !== text) button.textContent = text; };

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

const saveFailed = () => say('This browser could not save your page. Print it or use Download to share before closing the tab.');

// The page being worked on is kept automatically under 'doc'. Named copies are
// kept under 'page:<id>'. Both refer to photos, which are stored once by id.
let current = { id: null, name: '' }; // which saved page is open, if any
let savedPages = [];                  // {id, name, time, settings, photos}, newest first

const pageData = () => ({
  settings: { ...settings },
  photos: photos.map(({ id, ratio, faces, x, y, w }) => ({ id, ratio, faces, x, y, w })),
});

const writeDoc = () => store(kv => kv.put({ ...pageData(), current }, 'doc'));

let saveTimer;
function save() {
  renderPages();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  return writeDoc().catch(saveFailed);
}
// Do not lose the last moment's work when the tab is closed or switched away from.
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveNow(); });

function upgradeSettings({ heading, headingSize, ...saved }) {
  const result = { ...DEFAULTS, ...saved };
  // Pages saved when there was a separate heading: keep it if it was customised.
  if (heading && !/^\d{4}$/.test(heading)) result.body = `${heading}\n\n${result.body}`.trim();
  return result;
}

async function withImages(placed) {
  const result = [];
  for (const p of placed) {
    const saved = await store(kv => kv.get(p.id), 'readonly');
    if (saved) result.push({ ...p, url: URL.createObjectURL(new Blob([saved.data], { type: saved.type })) });
  }
  return result;
}

async function load() {
  const keys = await store(kv => kv.getAllKeys(), 'readonly');
  for (const key of keys.filter(k => k.startsWith('page:'))) {
    const page = await store(kv => kv.get(key), 'readonly');
    savedPages.push({ ...page, settings: upgradeSettings(page.settings) });
  }
  savedPages.sort((a, b) => b.time - a.time);
  const doc = await store(kv => kv.get('doc'), 'readonly');
  if (doc) {
    settings = upgradeSettings(doc.settings);
    current = doc.current || current;
    photos = await withImages(doc.photos);
  }
  // Removed photos are kept until the next visit so that Undo works.
  const keep = new Set([...photos, ...savedPages.flatMap(p => p.photos)].map(p => p.id));
  const unused = keys.filter(k => k !== 'doc' && !k.startsWith('page:') && !keep.has(k));
  await store(kv => { unused.forEach(k => kv.delete(k)); });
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
  // Without the invisible character a final empty line would take up no space.
  const text = s.body.endsWith('\n') ? s.body + '\u200b' : s.body;
  document.querySelectorAll('#text .copy').forEach(el => { el.textContent = text; });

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
  renderHeads();
  $('empty').hidden = photos.length > 0;
  $('arrange').disabled = $('mark').disabled = !photos.length;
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

// Outlines the area kept clear around each face, for a moment after the slider
// moves and all the time while heads are being marked.
let headsTimer = 0;
let marking = false;
function showHeads() {
  clearTimeout(headsTimer);
  headsTimer = setTimeout(() => { headsTimer = 0; renderHeads(); }, ARRANGE_DELAY + 2500);
  renderHeads();
}

function outline(x0, y0, x1, y1, className = '') {
  const box = document.createElement('div');
  box.className = className;
  Object.assign(box.style, { left: x0 + 'mm', top: y0 + 'mm', width: x1 - x0 + 'mm', height: y1 - y0 + 'mm' });
  return box;
}

function renderHeads() {
  const space = settings.headMargin, boxes = [];
  for (const p of marking || headsTimer ? photos : []) {
    const h = p.w / p.ratio;
    for (const f of p.faces || []) {
      const x0 = p.x + f.x * p.w, y0 = p.y + f.y * h, x1 = x0 + f.w * p.w, y1 = y0 + f.h * h;
      if (!marking) {
        boxes.push(outline(Math.max(p.x, x0 - space), Math.max(p.y, y0 - space), Math.min(p.x + p.w, x1 + space), Math.min(p.y + h, y1 + space)));
        continue;
      }
      const head = outline(x0, y0, x1, y1, 'head'), remove = document.createElement('button');
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove this head');
      remove.onclick = () => setHeads(p.id, faces => faces.filter(o => o !== f));
      head.append(remove);
      boxes.push(head);
    }
  }
  $('heads').replaceChildren(...boxes);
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

// How far the white shows beyond the letters: the thickness plus the blur, which
// has faded to about 2% after twice its radius.
const glowReach = () => settings.glowSize + 2 * settings.glowBlur;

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

function layoutProblem() {
  const { margin, gap, headMargin, seed } = settings, texts = textShapes();
  const options = { ...pageSize(), margin, gap, headMargin, glow: glowReach(), texts, faces: photos.map(p => p.faces) };
  return [photos.map(p => p.ratio), options, seed];
}

function applyLayout([, { texts }], { rects, text }) {
  settings.textWidth = texts[text].width;
  photos = photos.map((p, i) => ({ ...p, x: rects[i].x, y: rects[i].y, w: rects[i].w }));
  renderSettings();
  renderPhotos();
  checkPage();
  save();
}

// On this thread, for when the answer is needed at once.
function arrange() {
  const problem = layoutProblem();
  applyLayout(problem, AutoLayout.autoLayout(...problem));
}

const layoutScript = document.querySelector('script[src^="layout.js"]').src;
let worker = null;
let job = null; // the search in progress, if any: { stop() }

// On a background thread. Resolves to false if something changed before it finished.
function arrangeInBackground() {
  cancelArrange();
  const problem = layoutProblem();
  return new Promise(resolve => {
    const finish = result => {
      job = null;
      showBusy();
      if (result) applyLayout(problem, result);
      resolve(Boolean(result));
    };
    const failed = () => { // no workers here, e.g. when opened as a local file
      worker = null;
      finish(AutoLayout.autoLayout(...problem));
    };
    job = { stop() { worker.terminate(); worker = null; finish(null); } };
    showBusy();
    try {
      worker = worker || new Worker(layoutScript);
      worker.onmessage = event => finish(event.data);
      worker.onerror = event => { event.preventDefault(); failed(); };
      worker.postMessage(problem);
    } catch { failed(); }
  });
}

function showBusy() {
  setLabel($('arrange'), job ? 'Arranging…' : 'Auto layout');
  $('arrange').setAttribute('aria-busy', Boolean(job));
}

// Is any face behind the text, or behind a photo stacked above its own?
function faceHidden() {
  const covers = (o, x, y, w, h) =>
    Math.min(x + w, o.x + o.w) - Math.max(x, o.x) > w * 0.1 && Math.min(y + h, o.y + o.h) - Math.max(y, o.y) > h * 0.1;
  const g = glowReach();
  const lines = textLines().map(l => ({ x: l.x - g, y: l.y - g, w: l.w + 2 * g, h: l.h + 2 * g }));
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

// Wait for a pause in the changes before rearranging.
const ARRANGE_DELAY = 1500;
let arrangeTimer = 0;

// Returns whether a rearrangement was waiting or under way.
function cancelArrange() {
  const wanted = Boolean(arrangeTimer || job);
  clearTimeout(arrangeTimer);
  arrangeTimer = 0;
  if (job) job.stop();
  return wanted;
}

// Saving and sharing do any outstanding rearrangement first.
const finishArrange = async () => { if (cancelArrange()) await arrangeInBackground(); };

function changed({ relayout = false } = {}) {
  const wanted = cancelArrange() || relayout;
  renderPhotos();
  checkPage();
  save();
  if (editing) {
    textChanged = textChanged || wanted;
  } else if (wanted && settings.auto && photos.length && !marking) {
    arrangeTimer = setTimeout(arrangeInBackground, ARRANGE_DELAY);
  }
}

// Moving a photo by hand turns automatic rearranging off, so it is not undone.
function manual() {
  cancelArrange();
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
      if (p) p.faces = [...faces, ...(p.faces || [])]; // keep any marked by hand meanwhile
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
  let unsaved = false, arranging = false;
  if (added.length) {
    remember();
    const { W, H } = pageSize();
    added.forEach((p, i) => {
      p.w = Math.min(60, 60 * p.ratio);
      p.x = W / 2 - p.w / 2 + (i % 8) * 5 - 18;
      p.y = H / 2 - p.w / p.ratio / 2 + (i % 8) * 5 - 18;
    });
    cancelArrange(); // any search in progress is for the old set of photos
    photos = [...photos, ...added.map(({ saved, ...p }) => p)];
    if (settings.auto && !marking) arranging = arrangeInBackground();
    try { await store(kv => { added.forEach(p => kv.put(p.saved, p.id)); }); } catch { unsaved = true; }
  }
  if (added.length) {
    if (!await arranging) changed({ relayout: true });
    if (marking) headsChanged = true; // arrange them when marking ends
  } else {
    checkPage();
  }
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
  const page = [...event.dataTransfer.files].find(isPageFile);
  if (page) importFile(page);
  else addFiles(event.dataTransfer.files);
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

/* ---------- editing the text on the page ---------- */

let editing = false;
let textChanged = false; // rearrange once editing ends, so nothing moves under the cursor

// Is this point on the words, or on blank paper between them?
function isOnText({ clientX: x, clientY: y, target }) {
  if (marking || editing || !target.closest('#sheet')) return false;
  const inside = r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const ink = document.querySelector('.ink');
  if (!inside(ink.getBoundingClientRect())) return false;
  if (!target.closest('.photo')) return true;
  const range = document.createRange();
  range.selectNodeContents(ink);
  return [...range.getClientRects()].some(inside);
}

// Where in the text a point falls. Browsers' own lookups for this disagree when
// other things lie under the text, so compare with the letters' positions.
function letterAt(x, y) {
  const node = document.querySelector('.ink').firstChild, text = settings.body;
  if (!node) return 0;
  const range = document.createRange();
  let best = Infinity, at = text.length;
  for (let i = 0; i < text.length; i++) {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const r = range.getBoundingClientRect();
    if (!r.height) continue;
    const line = Math.abs(y - (r.top + r.bottom) / 2) * 1000; // the right line matters most
    if (line + Math.abs(x - r.left) < best) { best = line + Math.abs(x - r.left); at = i; }
    if (text[i] !== '\n' && line + Math.abs(x - r.right) < best) { best = line + Math.abs(x - r.right); at = i + 1; }
  }
  return at;
}

function startEditing(at) {
  const box = $('page-edit');
  select(null);
  textChanged = cancelArrange();
  editing = true;
  $('desk').classList.remove('over-text');
  box.value = settings.body;
  box.hidden = false;
  box.focus({ preventScroll: true });
  box.setSelectionRange(at, at);
}

function stopEditing() {
  if (!editing) return;
  editing = false;
  $('page-edit').hidden = true;
  if (textChanged) changed({ relayout: true });
}

$('page-edit').oninput = event => {
  settings.body = event.target.value;
  renderSettings();
  changed({ relayout: true });
};
$('page-edit').onblur = stopEditing;
// For keyboards: Tab to the text, then Enter.
document.querySelector('.ink').onkeydown = event => {
  if (event.key !== 'Enter' || marking) return;
  event.preventDefault();
  startEditing(settings.body.length);
};
$('page-edit').onscroll = event => { event.target.scrollTop = 0; };
$('page-edit').onkeydown = event => { if (event.key === 'Escape') event.target.blur(); };

// A click edits; a drag that starts on the text still moves the photo or the page.
let pressedText = null;
$('desk').addEventListener('pointerdown', event => {
  pressedText = event.button === 0 && !spaceHeld && event.target !== $('grip') && isOnText(event)
    ? { x: event.clientX, y: event.clientY } : null;
}, true);
$('desk').addEventListener('click', event => {
  if (!pressedText || Math.hypot(event.clientX - pressedText.x, event.clientY - pressedText.y) > 4) return;
  const { x, y } = pressedText;
  pressedText = null;
  startEditing(letterAt(x, y));
});
$('desk').addEventListener('pointermove', event => {
  if (event.pointerType !== 'touch' && !event.buttons) $('desk').classList.toggle('over-text', isOnText(event));
});

/* ---------- marking heads by hand ---------- */

let headsChanged = false;

function setMarking(on) {
  marking = on;
  document.body.classList.toggle('marking', on);
  $('mark').setAttribute('aria-pressed', on);
  $('mark').textContent = on ? 'Done marking heads' : 'Mark heads by hand';
  $('mark-hint').hidden = !on;
  clearTimeout(headsTimer);
  headsTimer = 0;
  selectedId = null;
  // Hold still while heads are being marked, and catch up afterwards.
  if (on) headsChanged = cancelArrange();
  renderPhotos();
}

$('mark').onclick = () => {
  setMarking(!marking);
  if (marking || !headsChanged) return;
  changed({ relayout: true });
  if (!settings.auto) say('Press Auto layout to arrange the page around the heads you marked.');
};

function setHeads(id, change) {
  const p = find(id);
  remember();
  p.faces = change(p.faces || []); // a new array, so Undo still has the old one
  headsChanged = true;
  changed();
}

// Drag to draw a box, or click for one of a typical size.
function drawHead(event, el) {
  event.preventDefault();
  const p = find(el.dataset.id), mm = mmPerPixel(), h = p.w / p.ratio;
  const sheet = $('sheet').getBoundingClientRect();
  const at = e => ({
    x: Math.min(p.x + p.w, Math.max(p.x, (e.clientX - sheet.left) * mm)),
    y: Math.min(p.y + h, Math.max(p.y, (e.clientY - sheet.top) * mm)),
  });
  const start = at(event);
  let to = start, preview = null;
  el.setPointerCapture(event.pointerId);
  const move = e => {
    if (pinching()) return;
    to = at(e);
    if (preview) preview.remove();
    preview = outline(Math.min(start.x, to.x), Math.min(start.y, to.y), Math.max(start.x, to.x), Math.max(start.y, to.y), 'head');
    $('heads').append(preview);
  };
  const end = e => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', end);
    el.removeEventListener('pointercancel', end);
    if (preview) preview.remove();
    if (e.type === 'pointercancel' || pinching() || !find(p.id)) return;
    let w = Math.abs(to.x - start.x), tall = Math.abs(to.y - start.y);
    let x = Math.min(start.x, to.x), y = Math.min(start.y, to.y);
    const dragged = Math.hypot(w, tall) / mm > 8;
    if (!dragged) {
      // The same size as the other heads in this photo, or a fair guess.
      const sizes = (p.faces || []).map(f => f.h * h).sort((a, b) => a - b);
      tall = sizes[sizes.length >> 1] || Math.min(p.w, h) * 0.25;
      w = Math.min(p.w, tall * 0.8);
      x = Math.min(p.x + p.w - w, Math.max(p.x, start.x - w / 2));
      y = Math.min(p.y + h - tall, Math.max(p.y, start.y - tall / 2));
    } else if (Math.min(w, tall) / mm < 4) {
      return; // a stray line, not a box
    }
    const part = v => Math.min(1, Math.max(0, v));
    setHeads(p.id, faces => [...faces, { x: part((x - p.x) / p.w), y: part((y - p.y) / h), w: part(w / p.w), h: part(tall / h) }]);
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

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
  if (event.target.closest('#zoom, #heads button, #page-edit') || pinching()) return;
  if (event.button === 1 || spaceHeld) { pan(event); return; }
  const resizing = event.target === $('grip');
  const el = resizing ? event.target : event.target.closest('.photo');
  if (event.button) return;
  if (!el) { select(null); pan(event); return; }
  if (marking) { drawHead(event, el); return; }
  const id = resizing ? selectedId : el.dataset.id;
  let p = find(id), start = { ...p }, mm = mmPerPixel();
  let moved = false;
  select(p.id);
  el.setPointerCapture(event.pointerId);

  const move = e => {
    if (pinching()) return;
    const dx = (e.clientX - event.clientX) * mm, dy = (e.clientY - event.clientY) * mm;
    if (!moved) {
      if (Math.hypot(dx, dy) < 1) return;
      moved = true;
      manual();
      p = find(id); // the page may have been rearranged since the press
      start = { ...p };
      remember();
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
  if (el && !marking && el.dataset.id !== selectedId) select(el.dataset.id);
});

addEventListener('keydown', event => {
  if (event.target.closest('input, textarea, select')) return;
  if (marking && event.key === 'Escape') { $('mark').click(); return; }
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
  const wanted = cancelArrange(); // its answer would be for the old settings
  const { type, value, checked } = event.target;
  settings[key] = type === 'checkbox' ? checked : type === 'range' ? Number(value) : value;
  if (key === 'textWidth') settings.autoWidth = false; // the user has picked a width
  renderSettings();
  if (key === 'headMargin') showHeads();
  if (key === 'font') await loadFont();
  changed({ relayout: wanted || key !== 'color' });
});

$('arrange').onclick = () => {
  if (marking) setMarking(false);
  remember();
  settings.seed++;
  arrangeInBackground();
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

/* ---------- saved pages ---------- */

const currentPage = () => savedPages.find(p => p.id === current.id);

function hasUnsavedChanges() {
  const saved = currentPage();
  // Faces missing from the saved page may be detected later; that is not a change.
  const pending = new Set(saved ? saved.photos.filter(p => !p.faces).map(p => p.id) : []);
  const text = page => JSON.stringify([page.settings, page.photos.map(({ faces, ...p }) => [p, pending.has(p.id) ? 0 : faces])]);
  if (saved) return saved.name !== current.name.trim() || text(saved) !== text(pageData());
  return photos.length > 0 || settings.body.trim() !== '';
}

let pagesShown = '';
function renderPages() {
  const unsaved = hasUnsavedChanges();
  setLabel($('save'), currentPage() && !unsaved ? 'Saved' : 'Save');
  $('save-copy').hidden = !currentPage();
  const showing = JSON.stringify([unsaved, current.id, savedPages.map(p => [p.id, p.name, p.time])]);
  if (showing === pagesShown) return; // see setLabel
  pagesShown = showing;
  $('pages').replaceChildren(...savedPages.map(page => {
    const item = document.createElement('li'), name = document.createElement('span'), when = document.createElement('small');
    const open = page.id === current.id;
    item.classList.toggle('current', open);
    name.className = 'name';
    const date = new Date(page.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    when.textContent = open ? (unsaved ? 'Open, with unsaved changes' : 'Open') : date;
    name.append(page.name, when);
    const button = (label, action) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.setAttribute('aria-label', `${label} ${page.name}`);
      b.onclick = action;
      return b;
    };
    item.append(name);
    if (!open || unsaved) item.append(button(open ? 'Revert' : 'Open', () => openSaved(page)));
    item.append(button('Delete', () => deleteSaved(page)));
    return item;
  }));
}

function freeName(wanted, pages = savedPages) {
  const taken = new Set(pages.map(p => p.name));
  let name = wanted;
  for (let n = 2; taken.has(name); n++) name = `${wanted} (${n})`;
  return name;
}

async function savePage(asCopy) {
  await finishArrange();
  const id = !asCopy && currentPage() ? current.id : crypto.randomUUID();
  const others = savedPages.filter(p => p.id !== id);
  const name = freeName(current.name.trim() || 'Annual update', others);
  const page = { id, name, time: Date.now(), ...pageData() };
  try {
    await store(kv => kv.put(page, 'page:' + id));
  } catch { saveFailed(); return; }
  savedPages = [page, ...others];
  current = { id, name };
  $('page-name').value = name;
  renderPages();
  await saveNow();
  say(`Saved “${name}” in this browser.`);
  // Ask the browser not to clear this site's data when disk space runs low.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

// Replaces the page on the desk.
async function showPage(newSettings, newPhotos, newCurrent) {
  cancelArrange();
  photos.forEach(p => URL.revokeObjectURL(p.url));
  photos = [];
  if (marking) setMarking(false);
  selectedId = null;
  renderPhotos(); // drops the old images before their ids can be reused
  photos = newPhotos;
  settings = newSettings;
  current = newCurrent;
  history.length = 0;
  $('page-name').value = current.name;
  renderSettings();
  await saveNow();
  await loadFont();
  changed();
  if (photos.some(p => !p.faces)) findMissingFaces();
}

const okToReplace = () => !hasUnsavedChanges() ||
  confirm('The page you are working on has changes that are not in a saved page. Replace it and lose them?');

async function openSaved(page) {
  if (!okToReplace()) return;
  try {
    await showPage({ ...page.settings }, await withImages(page.photos), { id: page.id, name: page.name });
  } catch { say('That page could not be opened.'); }
}

async function deleteSaved(page) {
  if (!confirm(`Delete the saved page “${page.name}”? This cannot be undone.`)) return;
  // Its photos are cleared on the next visit, unless another page uses them.
  try { await store(kv => kv.delete('page:' + page.id)); } catch { say('That page could not be deleted.'); return; }
  savedPages = savedPages.filter(p => p !== page);
  if (current.id === page.id) current = { ...current, id: null };
  save();
}

$('save').onclick = () => savePage(false);
$('save-copy').onclick = () => savePage(true);
$('page-name').oninput = event => { current.name = event.target.value; save(); };

$('reset').onclick = async () => {
  if (okToReplace()) await showPage({ ...DEFAULTS }, [], { id: null, name: '' });
};

/* ---------- sharing as a file ---------- */

const FILE_FORMAT = 'annual-update-page';

const toDataUrl = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

$('export').onclick = async () => {
  if (!photos.length && !settings.body.trim()) { say('There is nothing on the page to share yet.'); return; }
  await finishArrange();
  const name = current.name.trim() || 'Annual update';
  try {
    const page = pageData(), urls = photos.map(p => p.url), parts = [];
    for (const [i, { id, ...p }] of page.photos.entries()) {
      const image = await toDataUrl(await (await fetch(urls[i])).blob());
      parts.push((i ? ',' : '') + JSON.stringify({ ...p, image }));
    }
    const head = JSON.stringify({ format: FILE_FORMAT, version: 1, name, settings: page.settings }).slice(0, -1);
    const blob = new Blob([head, ',"photos":[', ...parts, ']}'], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    const fileName = name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'Annual update';
    link.download = fileName + '.annualupdate.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    say(`Downloaded “${name}” (${(blob.size / 1e6).toFixed(1)} MB). Send that file to share the page.`);
  } catch { say('The page could not be downloaded.'); }
};

// Shared files come from other people, so only take values the controls allow.
function safeSettings(given) {
  const result = { ...DEFAULTS };
  for (const input of document.querySelectorAll('[data-set]')) {
    const key = input.dataset.set, value = given && given[key];
    if (typeof value !== typeof DEFAULTS[key]) continue;
    if (input.type === 'range') {
      if (Number.isFinite(value)) result[key] = Math.min(Number(input.max), Math.max(Number(input.min), value));
    } else if (input.tagName === 'SELECT') {
      if ([...input.options].some(o => o.value === value)) result[key] = value;
    } else if (input.getAttribute('type') === 'color') { // .type says 'text' where there is no colour picker
      if (/^#[0-9a-f]{6}$/i.test(value)) result[key] = value;
    } else {
      result[key] = value;
    }
  }
  if (given && typeof given.body === 'string') result.body = given.body;
  if (given && Number.isSafeInteger(given.seed)) result.seed = given.seed;
  return result;
}

async function safePhoto(given) {
  const match = /^data:(image\/(?:jpeg|png|webp|gif|avif|bmp));base64,/.exec(given.image);
  const place = [given.x, given.y, given.w];
  if (!match || !place.every(v => Number.isFinite(v) && Math.abs(v) < 2000) || given.w <= 0) throw new Error('bad photo');
  const blob = await (await fetch(given.image)).blob();
  const bitmap = await createImageBitmap(blob); // proves it really is an image
  const ratio = bitmap.width / bitmap.height;
  bitmap.close();
  const isFace = f => f && [f.x, f.y, f.w, f.h].every(v => Number.isFinite(v) && v >= 0 && v <= 1);
  const faces = Array.isArray(given.faces) && given.faces.every(isFace)
    ? given.faces.map(({ x, y, w, h }) => ({ x, y, w, h })) : undefined;
  return {
    photo: { id: crypto.randomUUID(), url: URL.createObjectURL(blob), ratio, faces, x: given.x, y: given.y, w: given.w },
    saved: { type: match[1], data: await blob.arrayBuffer() },
  };
}

async function importFile(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
    if (data.format !== FILE_FORMAT || !Array.isArray(data.photos)) throw new Error('wrong format');
  } catch { say(`“${file.name}” is not an Annual Update page.`); return; }
  if (data.version !== 1) { say('That file was made by a newer version. Refresh this site and try again.'); return; }
  if (!okToReplace()) return;
  say('Importing…');
  const added = [];
  let failed = 0, unsaved = false;
  for (const given of data.photos) {
    try { added.push(await safePhoto(given)); } catch { failed++; }
  }
  try { await store(kv => { added.forEach(a => kv.put(a.saved, a.photo.id)); }); } catch { unsaved = true; }
  const name = freeName(String(data.name || 'Annual update').slice(0, 80));
  await showPage(safeSettings(data.settings), added.map(a => a.photo), { id: null, name });
  if (unsaved) saveFailed();
  else say(`Imported “${name}”. Press Save to keep it with your saved pages.` + (failed ? ` ${failed} photo${failed > 1 ? 's' : ''} could not be read.` : ''));
}

const isPageFile = file => /\.json$/i.test(file.name) || file.type === 'application/json';
$('import').onclick = () => $('import-file').click();
$('import-file').onchange = event => {
  const [file] = event.target.files;
  if (file) importFile(file);
  event.target.value = '';
};

$('print').onclick = () => print();
// The browser does not wait here, so finish any rearrangement on this thread.
addEventListener('beforeprint', () => {
  stopEditing();
  if (cancelArrange()) arrange();
});

/* ---------- start ---------- */

// Measuring text before its font arrives would give the wrong line boxes.
const loadFont = () => document.fonts.load(`500 20px "${settings.font}"`).catch(() => {});

(async () => {
  try { await load(); } catch { saveFailed(); }
  $('page-name').value = current.name;
  renderSettings();
  renderPhotos();
  renderPages();
  new ResizeObserver(fit).observe($('desk'));
  await loadFont();
  checkPage();
  if (photos.some(p => !p.faces)) await findMissingFaces();
})();
