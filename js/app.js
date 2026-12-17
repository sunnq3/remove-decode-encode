import { sanitize } from './jpeg.js';
import {
  makeRandom, fromBitmap, cropRandom, rotateCover, flipHorizontal, resize,
  getPixels, putPixels, gaussianBlur, addNoise, grayscale, jitter,
} from './pixels.js';
import { loadExifTool, readAll, groupName, tagName, isIdentifying, metadataCount } from './meta.js';

// ---------------- Options ----------------
// effect: h = helps fingerprint degradation, s = slight, n = no effect

const MAIN_OPTIONS = [
  { id: 'downscale', label: 'Downscale', effect: 'h', param: { id: 'downscalePct', min: 20, max: 95, step: 1, fmt: (v) => `${v}%` },
    desc: 'Shrinks the photo. Averages away sensor noise and hides the camera’s native resolution.' },
  { id: 'crop', label: 'Random edge crop', effect: 'h', param: { id: 'cropMax', min: 2, max: 64, step: 1, fmt: (v) => `≤${v}px` },
    desc: 'Trims a random few pixels off each edge so the sensor pattern no longer lines up.' },
  { id: 'rotate', label: 'Micro-tilt', effect: 'h', param: { id: 'rotateMax', min: 0.1, max: 2, step: 0.1, fmt: (v) => `≤${(+v).toFixed(1)}°` },
    desc: 'Tilts by a tiny random angle, zoomed to fill. Resampling scrambles pixel noise.' },
  { id: 'blur', label: 'Soften', effect: 'h', param: { id: 'blurSigma', min: 0.3, max: 3, step: 0.1, fmt: (v) => `${(+v).toFixed(1)}px` },
    desc: 'Light blur. Removes the fine noise where sensor fingerprints live.' },
  { id: 'noise', label: 'Add grain', effect: 'h', param: { id: 'noiseSigma', min: 0.5, max: 8, step: 0.5, fmt: (v) => `${(+v).toFixed(1)}` },
    desc: 'Adds new random grain that buries what’s left of the sensor noise.' },
  { id: 'jitter', label: 'Tone jitter', effect: 's',
    desc: 'Shifts brightness and contrast 1–3% at random. Breaks exact pixel matches.' },
  { id: 'grayscale', label: 'Black and white', effect: 's',
    desc: 'Drops all colour information.' },
  { id: 'flip', label: 'Mirror', effect: 's',
    desc: 'Flips left to right. Forensic tools check for this, so it helps little.' },
  { id: 'verify', label: 'Check the result', effect: null,
    desc: 'Reads the cleaned file with ExifTool and lists everything left in it.' },
];

const MORE_OPTIONS = [
  { id: 'quality', type: 'range', label: 'Quality', effect: 's', min: 50, max: 100, step: 1, fmt: (v) => `${v}`,
    desc: 'Lower erases more detail (and leftover noise) but adds blockiness. 90–95 looks identical.' },
  { id: 'passes', type: 'range', label: 'Extra recompressions', effect: 's', min: 0, max: 3, step: 1, fmt: (v) => `${v}`,
    desc: 'Re-encodes this many more times. Each pass erodes a little more detail.' },
  { id: 'smoothing', label: 'Encoder smoothing', effect: 'h', moz: true, param: { id: 'smoothingAmt', min: 1, max: 100, step: 1, fmt: (v) => `${v}` },
    desc: 'mozjpeg’s noise-smoothing filter, applied while compressing.' },
  { id: 'subsampling', type: 'select', label: 'Colour resolution', effect: 'n', moz: true,
    choices: [['420', '4:2:0 (standard)'], ['444', '4:4:4 (full)']],
    desc: '4:2:0 is what cameras and websites use. 4:4:4 keeps full colour detail.' },
  { id: 'quantTable', type: 'select', label: 'Compression tables', effect: 'n', moz: true,
    choices: [['0', 'Standard'], ['3', 'ImageMagick'], ['2', 'MS-SSIM'], ['1', 'Flat']],
    desc: 'Replaces your camera’s tables, which can hint at its model. Standard is the most common.' },
  { id: 'progressive', label: 'Progressive', effect: 'n', moz: true,
    desc: 'Loads blurry-to-sharp. Cameras write the default (baseline).' },
  { id: 'jfif', label: 'JFIF header', effect: 'n',
    desc: 'Off = no header at all, only image data. On = 18 standard bytes (version, aspect ratio).' },
  { id: 'encoder', type: 'select', label: 'Encoder', effect: 'n',
    choices: [['mozjpeg', 'mozjpeg (built in)'], ['browser', 'Browser’s own']],
    desc: 'The browser’s encoder ignores colour resolution, tables, progressive and smoothing.' },
];

const PRESETS = {
  metadata: { label: 'Metadata only', values: { downscale: false, crop: false, rotate: false, blur: false, noise: false, jitter: false, grayscale: false, flip: false, quality: 95, smoothing: false, passes: 0 } },
  balanced: { label: 'Balanced', values: { downscale: true, downscalePct: 85, crop: true, cropMax: 8, rotate: false, blur: true, blurSigma: 0.6, noise: true, noiseSigma: 1.5, jitter: false, grayscale: false, flip: false, quality: 92, smoothing: false, passes: 0 } },
  maximum: { label: 'Maximum', values: { downscale: true, downscalePct: 60, crop: true, cropMax: 16, rotate: true, rotateMax: 0.7, blur: true, blurSigma: 1.0, noise: true, noiseSigma: 3, jitter: true, grayscale: false, flip: false, quality: 88, smoothing: true, smoothingAmt: 15, passes: 1 } },
};

const DEFAULTS = {
  downscale: true, downscalePct: 85, crop: true, cropMax: 8, rotate: false, rotateMax: 0.5,
  blur: true, blurSigma: 0.6, noise: true, noiseSigma: 1.5, jitter: false, grayscale: false, flip: false,
  verify: true, encoder: 'mozjpeg', quality: 92, subsampling: '420', quantTable: '0', progressive: false,
  smoothing: false, smoothingAmt: 10, passes: 0, jfif: false,
};

// ---------------- DOM helpers ----------------

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'value') e.value = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
};
const put = (parent, ...kids) => { for (const k of kids) if (k) parent.append(k); };
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const tick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const fmtById = {};

// ---------------- Options UI ----------------

function dot(effect) {
  if (!effect) return null;
  const t = { h: 'Helps against fingerprinting', s: 'Slight help against fingerprinting', n: 'No effect on fingerprinting' }[effect];
  return el('span', { class: `dot ${effect}`, title: t, 'aria-label': t });
}

function slider(id, p) {
  fmtById[id] = p.fmt;
  const input = el('input', { type: 'range', id, min: p.min, max: p.max, step: p.step });
  const out = el('output', { id: id + 'Out' });
  input.addEventListener('input', () => { out.textContent = p.fmt(input.value); });
  return el('span', { class: 'ctl' }, input, out);
}

function optionRow(o) {
  const top = el('div', { class: 'row-top' });
  if (o.type === 'range' || o.type === 'select') {
    put(top, el('label', { class: 'name plain', for: o.id, text: o.label }), dot(o.effect));
    if (o.type === 'range') top.append(slider(o.id, o));
    else top.append(el('span', { class: 'ctl' }, el('select', { id: o.id }, o.choices.map(([v, t]) => el('option', { value: v, text: t })))));
  } else {
    put(top, el('label', { class: 'check' }, el('input', { type: 'checkbox', id: o.id }), el('span', { class: 'name', text: o.label })), dot(o.effect));
    if (o.param) top.append(slider(o.param.id, o.param));
  }
  return el('div', { class: 'row', 'data-id': o.id, 'data-moz': o.moz ? '1' : null, 'data-toggle': o.type ? null : '1' }, top, el('div', { class: 'desc', text: o.desc }));
}

function buildOptions() {
  $('#mainOptions').append(...MAIN_OPTIONS.map(optionRow));
  $('#moreOptions').append(...MORE_OPTIONS.map(optionRow));
  for (const [key, p] of Object.entries(PRESETS)) {
    $('#presets').append(el('button', { type: 'button', 'data-preset': key, text: p.label, onclick: () => applyPreset(key) }));
  }
  const onChange = (e) => {
    if (e.type === 'input' && e.target.type !== 'range') return;
    markPreset(null);
    refresh();
    save();
  };
  for (const id of ['#mainOptions', '#moreOptions']) {
    $(id).addEventListener('input', onChange);
    $(id).addEventListener('change', onChange);
  }
}

function setValues(values) {
  for (const [k, v] of Object.entries(values)) {
    const input = document.getElementById(k);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = !!v; else input.value = String(v);
    const out = document.getElementById(k + 'Out');
    if (out && fmtById[k]) out.textContent = fmtById[k](input.value);
  }
  refresh();
}

function readSettings() {
  const s = {};
  for (const k of Object.keys(DEFAULTS)) {
    const i = document.getElementById(k);
    if (!i) continue;
    s[k] = i.type === 'checkbox' ? i.checked : i.type === 'range' ? parseFloat(i.value) : i.value;
  }
  return s;
}

function refresh() {
  const s = readSettings();
  for (const row of document.querySelectorAll('.row')) {
    const i = document.getElementById(row.dataset.id);
    row.classList.toggle('off', row.dataset.toggle === '1' && !i.checked);
    row.classList.toggle('na', row.dataset.moz === '1' && s.encoder !== 'mozjpeg');
  }
  const n = files.length;
  const btn = $('#clean');
  btn.disabled = !n || busy;
  btn.textContent = busy ? 'Working…' : n > 1 ? `Clean & download ${n} photos` : 'Clean & download';
  // Results made with other settings are flagged so it's clear they need another run.
  const key = JSON.stringify(s);
  for (const f of files) f.stale = !!f.result && f.result.key !== key;
  renderChips();
  const note = $('#staleNote');
  if (note) note.hidden = !selected()?.stale;
}

function applyPreset(key) { setValues(PRESETS[key].values); markPreset(key); save(); }
function markPreset(key) {
  for (const b of document.querySelectorAll('#presets button')) b.classList.toggle('on', b.dataset.preset === key);
  try { localStorage.setItem('scrub.preset', key || ''); } catch { /* no storage */ }
}
function save() { try { localStorage.setItem('scrub.settings', JSON.stringify(readSettings())); } catch { /* no storage */ } }
function load() {
  let saved = null, preset = 'balanced';
  try { saved = JSON.parse(localStorage.getItem('scrub.settings') || 'null'); const p = localStorage.getItem('scrub.preset'); if (p !== null) preset = p; } catch { /* no storage */ }
  setValues({ ...DEFAULTS, ...(saved || {}) });
  markPreset(saved ? preset || null : 'balanced');
}

// ---------------- Cleaning pipeline ----------------

let mozEncode = null;
const getMoz = async () => (mozEncode ||= (await import('../vendor/jsquash-jpeg/encode.js')).default);

async function encodeJpeg(img, s, notes) {
  if (s.encoder === 'mozjpeg') {
    try {
      const enc = await getMoz();
      return new Uint8Array(await enc(img, {
        quality: s.quality, baseline: !s.progressive, arithmetic: false, progressive: s.progressive,
        optimize_coding: true, smoothing: s.smoothing ? s.smoothingAmt : 0,
        color_space: s.grayscale ? 1 : 3, quant_table: parseInt(s.quantTable, 10),
        trellis_multipass: false, trellis_opt_zero: false, trellis_opt_table: false, trellis_loops: 1,
        auto_subsample: false, chroma_subsample: s.subsampling === '444' ? 1 : 2,
        separate_chroma_quality: false, chroma_quality: s.quality,
      }));
    } catch (err) { console.error(err); notes.fallback = true; }
  }
  const c = putPixels(img);
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Browser could not encode JPEG'))), 'image/jpeg', s.quality / 100));
  return new Uint8Array(await blob.arrayBuffer());
}

async function decode(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image', colorSpaceConversion: 'default' });
  } catch {
    const url = URL.createObjectURL(blob);
    try { const im = new Image(); im.src = url; await im.decode(); return im; } finally { URL.revokeObjectURL(url); }
  }
}

async function clean(file, s, status) {
  const rnd = makeRandom();
  const steps = [];
  const notes = {};
  status('Decoding');
  await tick();
  const bm = await decode(file);
  let canvas = fromBitmap(bm);
  bm.close?.();
  steps.push(`Rebuilt from raw pixels (${canvas.width}×${canvas.height}), original file discarded`);

  if (s.crop) { const r = cropRandom(canvas, s.cropMax, rnd); canvas = r.canvas; if (r.crop) steps.push(`Cropped ${r.crop.t}/${r.crop.r}/${r.crop.b}/${r.crop.l}px (top/right/bottom/left)`); }
  if (s.rotate) { const deg = (rnd() < 0.5 ? -1 : 1) * s.rotateMax * (0.4 + 0.6 * rnd()); canvas = rotateCover(canvas, deg); steps.push(`Tilted ${deg > 0 ? '+' : ''}${deg.toFixed(2)}°`); }
  if (s.flip) { canvas = flipHorizontal(canvas); steps.push('Mirrored'); }
  if (s.downscale) { status('Resizing'); await tick(); const b = `${canvas.width}×${canvas.height}`; canvas = resize(canvas, s.downscalePct / 100); steps.push(`Downscaled ${b} → ${canvas.width}×${canvas.height}`); }

  let img = getPixels(canvas);
  canvas.width = canvas.height = 1;
  if (s.blur) { status('Softening'); await tick(); gaussianBlur(img, s.blurSigma); steps.push(`Softened ${s.blurSigma.toFixed(1)}px`); }
  if (s.grayscale) { grayscale(img); steps.push('Black and white'); }
  if (s.jitter) { const j = jitter(img, rnd); const p = (v) => `${v > 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`; steps.push(`Brightness ${p(j.bright)}, contrast ${p(j.contrast)}`); }
  if (s.noise) { addNoise(img, s.noiseSigma, rnd); steps.push(`Added grain ${s.noiseSigma.toFixed(1)}`); }

  status('Encoding'); await tick();
  let bytes = await encodeJpeg(img, s, notes);
  for (let p = 0; p < s.passes; p++) {
    const b2 = await decode(new Blob([bytes], { type: 'image/jpeg' }));
    const c2 = fromBitmap(b2); b2.close?.();
    img = getPixels(c2);
    bytes = await encodeJpeg(img, s, notes);
  }
  const moz = s.encoder === 'mozjpeg' && !notes.fallback;
  steps.push(moz
    ? `Encoded (mozjpeg, quality ${s.quality}, ${s.grayscale ? 'grayscale' : s.subsampling === '444' ? '4:4:4' : '4:2:0'}${s.progressive ? ', progressive' : ''}${s.smoothing ? `, smoothing ${s.smoothingAmt}` : ''})`
    : `Encoded (browser encoder, quality ${s.quality})`);
  if (s.passes) steps.push(`${s.passes} extra recompression${s.passes > 1 ? 's' : ''}`);
  bytes = sanitize(bytes, { jfif: s.jfif });
  steps.push(s.jfif ? 'Stripped to image data + JFIF header' : 'Stripped to image data only, no headers');
  return { bytes, steps };
}

// ---------------- Files state ----------------

const files = [];
let selectedId = null;
let busy = false;
let nextId = 1;
const usedNames = new Set();
const selected = () => files.find((f) => f.id === selectedId);

function randomName() {
  let n;
  do { const r = new Uint32Array(1); crypto.getRandomValues(r); n = String(r[0] % 100000).padStart(5, '0') + '_cleaned.jpg'; } while (usedNames.has(n));
  usedNames.add(n);
  return n;
}

function computerFields(file) {
  return [
    { group: 'Computer', tag: 'File name', value: file.name },
    { group: 'Computer', tag: 'Size', value: `${fmtBytes(file.size)} (${file.size.toLocaleString()} bytes)` },
    { group: 'Computer', tag: 'Type', value: file.type || 'unknown' },
    { group: 'Computer', tag: 'Last modified', value: file.lastModified ? new Date(file.lastModified).toLocaleString() : 'unknown' },
  ];
}

async function addFiles(list) {
  const imgs = [...list].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|avif|gif|bmp|tiff?)$/i.test(f.name));
  if (!imgs.length) return;
  const first = nextId;
  for (const file of imgs) files.push({ id: nextId++, file, thumb: URL.createObjectURL(file), original: null, result: null });
  selectedId = first;
  document.body.classList.add('has-files');
  refresh();
  renderDetail();
  for (const f of files.filter((x) => !x.original && !x.reading)) {
    f.reading = true;
    const bytes = new Uint8Array(await f.file.arrayBuffer());
    const r = await readAll(bytes, f.file.name);
    f.original = { fields: [...computerFields(f.file), ...r.fields], engine: r.engine };
    f.reading = false;
    if (f.id === selectedId) renderDetail();
    renderChips();
  }
}

function removeFile(f) {
  URL.revokeObjectURL(f.thumb);
  if (f.result) { URL.revokeObjectURL(f.result.url); usedNames.delete(f.result.name); }
  files.splice(files.indexOf(f), 1);
  if (selectedId === f.id) selectedId = files[0]?.id ?? null;
  if (!files.length) document.body.classList.remove('has-files');
  refresh();
  renderDetail();
}

function download(url, name) {
  const a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
}

async function cleanAll() {
  if (busy || !files.length) return;
  busy = true;
  refresh();
  const s = readSettings();
  const key = JSON.stringify(s);
  for (const f of files) f.status = 'Waiting';
  renderChips();
  for (const f of [...files]) {
    try {
      const { bytes, steps } = await clean(f.file, s, (t) => { f.status = t; renderChips(); });
      if (f.result) { URL.revokeObjectURL(f.result.url); usedNames.delete(f.result.name); }
      const name = randomName();
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      f.result = { bytes, steps, name, url, key, fields: null };
      f.error = null;
      download(url, name);
      if (s.verify) {
        f.status = 'Checking';
        renderChips();
        const r = await readAll(bytes, name);
        f.result.fields = r.fields;
        f.result.engine = r.engine;
      }
    } catch (err) {
      console.error(err);
      f.error = /decode|source image|InvalidState|EncodingError/i.test(String(err)) ? 'This browser can’t open that image format.' : String(err.message || err);
    }
    f.status = null;
    f.stale = false;
    renderChips();
    if (f.id === selectedId) renderDetail();
    await new Promise((r) => setTimeout(r, 300));
  }
  busy = false;
  refresh();
  renderDetail();
}

// ---------------- Rendering ----------------

function renderChips() {
  const box = $('#chips');
  box.replaceChildren(...files.map((f) => {
    let state;
    if (f.status) state = f.status + '…';
    else if (f.error) state = 'Failed';
    else if (f.result) state = f.stale ? 'Settings changed' : `Cleaned → ${f.result.name}`;
    else if (f.original) state = `${metadataCount(f.original.fields)} metadata fields`;
    else state = 'Reading…';
    return el('div', {
      class: `chip${f.id === selectedId ? ' sel' : ''}${f.result && !f.stale ? ' done' : ''}${f.error ? ' err' : ''}`,
      role: 'button', tabindex: 0,
      onclick: () => { selectedId = f.id; renderChips(); renderDetail(); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectedId = f.id; renderChips(); renderDetail(); } },
    },
    el('img', { src: f.thumb, alt: '' }),
    el('span', { class: 'chip-text' }, el('span', { class: 'chip-name', text: f.file.name }), el('span', { class: 'chip-state', text: state })),
    el('button', { type: 'button', class: 'chip-x', title: 'Remove', 'aria-label': `Remove ${f.file.name}`, text: '×', onclick: (e) => { e.stopPropagation(); removeFile(f); } }));
  }));
}

function fieldTable(fields, filter) {
  const q = filter.trim().toLowerCase();
  const groups = new Map();
  for (const f of fields) {
    if (q && !(`${f.tag} ${tagName(f.tag)} ${f.value} ${groupName(f.group)}`.toLowerCase().includes(q))) continue;
    if (!groups.has(f.group)) groups.set(f.group, []);
    groups.get(f.group).push(f);
  }
  if (!groups.size) return el('p', { class: 'empty', text: q ? 'No matches.' : 'Nothing.' });
  const table = el('table', { class: 'fields' });
  for (const [g, rows] of groups) {
    table.append(el('tbody', {},
      el('tr', { class: 'grp' }, el('th', { colspan: 2 }, el('span', { text: groupName(g) }), el('span', { class: 'cnt', text: String(rows.length) }))),
      rows.map((f) => el('tr', { class: isIdentifying(f) ? 'id' : '' }, el('td', { class: 'k', text: tagName(f.tag) }), el('td', { class: 'v', text: f.value })))));
  }
  return table;
}

function renderDetail() {
  const f = selected();
  const box = $('#detail');
  if (!f) { box.replaceChildren(); return; }
  const filter = $('#filter')?.value || '';

  const o = f.original;
  const origCol = el('section', { class: 'col' },
    el('div', { class: 'col-head' },
      el('h3', { text: 'Original' }),
      o ? el('span', { class: 'pill bad', text: `${metadataCount(o.fields)} metadata fields` }) : el('span', { class: 'pill', text: 'Reading…' })),
    el('img', { class: 'preview', src: f.thumb, alt: 'Original' }),
    o ? el('p', { class: 'note', text: `Every field, read with ${o.engine}. Red rows can identify you, your device, a place or a time.` }) : null,
    o ? fieldTable(o.fields, filter) : el('p', { class: 'empty', text: 'Reading every field…' }));

  const r = f.result;
  let cleanCol;
  if (f.error) {
    cleanCol = el('section', { class: 'col' }, el('div', { class: 'col-head' }, el('h3', { text: 'Cleaned' })), el('p', { class: 'error', text: f.error }));
  } else if (!r) {
    cleanCol = el('section', { class: 'col placeholder' }, el('div', { class: 'col-head' }, el('h3', { text: 'Cleaned' })),
      el('p', { class: 'empty big', text: 'Press “Clean & download”. The cleaned file downloads automatically and everything left in it is listed here.' }));
  } else {
    const left = r.fields ? metadataCount(r.fields) : null;
    cleanCol = el('section', { class: 'col' },
      el('div', { class: 'col-head' },
        el('h3', { text: 'Cleaned' }),
        left === null ? el('span', { class: 'pill', text: 'Not checked' }) : el('span', { class: `pill ${left ? 'bad' : 'good'}`, text: `${left} metadata fields` })),
      el('img', { class: 'preview', src: r.url, alt: 'Cleaned' }),
      el('div', { class: 'dl' },
        el('a', { class: 'btn', href: r.url, download: r.name, text: `Download ${r.name}` }),
        el('span', { class: 'note', text: fmtBytes(r.bytes.length) })),
      el('p', { id: 'staleNote', class: 'stale', hidden: !f.stale, text: 'Settings changed since this was made. Press Clean & download again to apply them.' }),
      el('details', { class: 'steps' }, el('summary', { text: 'What was done' }), el('ol', {}, r.steps.map((s) => el('li', { text: s })))),
      r.fields ? el('p', { class: 'note', text: `Everything in the cleaned file, read with ${r.engine}. Only basic image properties remain.` }) : null,
      r.fields ? fieldTable(r.fields, filter) : el('p', { class: 'empty', text: 'Turn on “Check the result” to list what’s in the cleaned file.' }));
  }

  const search = el('input', { id: 'filter', type: 'search', placeholder: 'Search fields: GPS, serial, date, software…', value: filter });
  search.addEventListener('input', () => {
    const pos = search.selectionStart;
    renderDetail();
    const i = $('#filter');
    i.focus();
    i.setSelectionRange(pos, pos);
  });
  box.replaceChildren(el('div', { class: 'detail-bar' }, search), el('div', { class: 'cols' }, origCol, cleanCol));
}

// ---------------- Wiring ----------------

const fileInput = $('#file');
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
$('#clean').addEventListener('click', cleanAll);
$('#clearAll').addEventListener('click', () => { [...files].forEach(removeFile); });
let dragDepth = 0;
document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging'); if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });
document.addEventListener('paste', (e) => {
  const list = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (list.length) addFiles(list);
});

buildOptions();
load();
loadExifTool().catch((err) => console.error('ExifTool failed to load', err));
getMoz().catch(() => {});
