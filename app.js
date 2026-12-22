'use strict';

const $ = id => document.getElementById(id);
const MAX_PIXELS = 2600; // long edge; more than 300dpi at any size the page allows in practice
const now = new Date();

const DEFAULTS = {
  // In the first half of a year you are most likely writing about the last one.
  heading: String(now.getFullYear() - (now.getMonth() < 6 ? 1 : 0)),
  body: '',
  font: 'Playfair Display', align: 'center', color: '#1b1b1b',
  headingSize: 64, bodySize: 13, textWidth: 52,
  glowSize: 1.6, glowBlur: 1.2,
  orientation: 'portrait', margin: 8, gap: 3,
  auto: true, seed: 1,
};

let settings = { ...DEFAULTS };
let photos = [];        // {id, url, ratio, x, y, w} in mm; array order is stacking order
let selectedId = null;
const history = [];     // earlier `photos` arrays, for Undo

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
    const placed = photos.map(({ id, ratio, x, y, w }) => ({ id, ratio, x, y, w }));
    store(kv => kv.put({ settings, photos: placed }, 'doc')).catch(saveFailed);
  }, 300);
}

async function load() {
  const doc = await store(kv => kv.get('doc'), 'readonly');
  if (!doc) return;
  settings = { ...DEFAULTS, ...doc.settings };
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
    '--heading-size': s.headingSize + 'pt', '--body-size': s.bodySize + 'pt',
    '--text-width': s.textWidth + '%',
    '--glow-size': s.glowSize + 'mm', '--glow-blur': s.glowBlur + 'mm',
  };
  for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
  pageRule.textContent = `@page { size: A4 ${s.orientation}; margin: 0; }`;
  document.querySelectorAll('#text .heading').forEach(el => { el.textContent = s.heading; });
  document.querySelectorAll('#text .body').forEach(el => { el.textContent = s.body; });

  for (const input of document.querySelectorAll('[data-set]')) {
    const value = s[input.dataset.set];
    if (input.type === 'checkbox') input.checked = value;
    else if (input.value !== String(value)) input.value = value;
    const out = input.parentElement.querySelector('output');
    if (out) out.textContent = value + (input.dataset.unit === '%' ? '%' : ' ' + input.dataset.unit);
  }
  fit();
}

function fit() {
  const desk = $('desk'), { W, H } = pageSize(), mm = 96 / 25.4;
  const scale = Math.min((desk.clientWidth - 48) / (W * mm), (desk.clientHeight - 48) / (H * mm));
  document.documentElement.style.setProperty('--scale', Math.max(0.1, scale));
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
  return [...document.querySelectorAll('.ink > div')].flatMap(el => {
    range.selectNodeContents(el);
    return [...range.getClientRects()].filter(r => r.width > 1).map(r => ({
      x: (r.left - sheet.left) * mm, y: (r.top - sheet.top) * mm, w: r.width * mm, h: r.height * mm,
    }));
  });
}

function arrange() {
  const { margin, gap, seed } = settings;
  const rects = AutoLayout.autoLayout(photos.map(p => p.ratio), { ...pageSize(), margin, gap, lines: textLines() }, seed);
  photos = photos.map((p, i) => ({ ...p, x: rects[i].x, y: rects[i].y, w: rects[i].w }));
}

function checkText() {
  const { W, H } = pageSize();
  const over = textLines().some(l => l.y < 0 || l.y + l.h > H || l.x < 0 || l.x + l.w > W);
  say(over ? 'The text runs off the page. Make it smaller or wider.' : '');
}

const remember = () => {
  history.push(photos.map(p => ({ ...p })));
  if (history.length > 50) history.shift();
};

let arrangeTimer;
function changed({ relayout = false } = {}) {
  renderPhotos();
  checkText();
  save();
  clearTimeout(arrangeTimer);
  if (relayout && settings.auto && photos.length) {
    arrangeTimer = setTimeout(() => { arrange(); renderPhotos(); save(); }, 150);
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

async function addFiles(files) {
  files = [...files];
  if (!files.length) return;
  const added = [], failed = [];
  for (const file of files) {
    say(`Adding photo ${added.length + failed.length + 1} of ${files.length}…`);
    try { added.push(await readPhoto(file)); } catch { failed.push(file.name); }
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
  const resizing = event.target === $('grip');
  const el = resizing ? event.target : event.target.closest('.photo');
  if (!el) { select(null); return; }
  if (event.button) return;
  const p = find(resizing ? selectedId : el.dataset.id), start = { ...p }, mm = mmPerPixel();
  let moved = false;
  select(p.id);
  el.setPointerCapture(event.pointerId);

  const move = e => {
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
  photos = history.pop();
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
const loadFont = () => Promise.all([500, 700].map(weight =>
  document.fonts.load(`${weight} 20px "${settings.font}"`))).catch(() => {});

(async () => {
  try { await load(); } catch { saveFailed(); }
  renderSettings();
  renderPhotos();
  new ResizeObserver(fit).observe($('desk'));
  await loadFont();
  checkText();
})();
