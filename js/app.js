import { inspect, sanitize, verify } from './jpeg.js';
import {
  makeRandom, fromBitmap, cropRandom, rotateCover, flipHorizontal, resize,
  getPixels, putPixels, gaussianBlur, addNoise, grayscale, jitter,
} from './pixels.js';

// ---------- Option definitions (label, explanation, fingerprint effect) ----------

const EFFECT = {
  helps: 'Fingerprint: helps',
  slight: 'Fingerprint: slight',
  none: 'Fingerprint: none',
};
const EFFECT_TITLE = {
  helps: 'Meaningfully degrades the camera sensor fingerprint',
  slight: 'Small or partial effect on the camera sensor fingerprint',
  none: 'Does not affect the camera sensor fingerprint',
};

const GROUPS = [
  {
    title: 'Pixel changes',
    blurb: 'These alter the image itself. They are what weakens the sensor fingerprint (PRNU), the noise pattern every camera sensor leaves in its photos that forensic tools can match back to the device.',
    options: [
      {
        id: 'downscale', type: 'toggle', label: 'Downscale', effect: 'helps',
        param: { id: 'downscalePct', min: 20, max: 95, step: 1, fmt: (v) => `${v}%` },
        desc: 'Shrinks the image to this size. Averaging neighbouring pixels washes out much of the sensor noise, and the camera’s native resolution (which hints at the model) disappears.',
      },
      {
        id: 'crop', type: 'toggle', label: 'Random edge crop', effect: 'helps',
        param: { id: 'cropMax', min: 2, max: 64, step: 1, fmt: (v) => `up to ${v}px` },
        desc: 'Trims a random 1–N pixels from each edge, different every run. Shifts the pixel grid so the sensor pattern no longer lines up with reference photos, and breaks alignment with the original 8×8 compression blocks.',
      },
      {
        id: 'rotate', type: 'toggle', label: 'Micro-rotation', effect: 'helps',
        param: { id: 'rotateMax', min: 0.1, max: 2, step: 0.1, fmt: (v) => `up to ${(+v).toFixed(1)}°` },
        desc: 'Rotates by a small random angle and zooms in just enough to hide the corners. Resampling at a sub-pixel angle scrambles the pixel-level noise pattern. Costs a little sharpness and a sliver of the frame.',
      },
      {
        id: 'blur', type: 'toggle', label: 'Denoise (blur)', effect: 'helps',
        param: { id: 'blurSigma', min: 0.3, max: 3, step: 0.1, fmt: (v) => `${(+v).toFixed(1)}px` },
        desc: 'Gaussian blur at this radius. Sensor fingerprints live in the finest pixel-to-pixel noise, which this removes. Becomes visibly soft above about 1px.',
      },
      {
        id: 'noise', type: 'toggle', label: 'Add fresh grain', effect: 'helps',
        param: { id: 'noiseSigma', min: 0.5, max: 8, step: 0.5, fmt: (v) => `${(+v).toFixed(1)} levels` },
        desc: 'Adds new random grain (strength in 8-bit brightness levels). Buries whatever original sensor noise is left under noise that comes from nowhere. Most effective together with blur.',
      },
      {
        id: 'jitter', type: 'toggle', label: 'Brightness / contrast jitter', effect: 'slight',
        desc: 'Nudges brightness and contrast by a random 1–3% each. Changes nearly every pixel value, which defeats exact pixel hashes, but sensor fingerprints largely survive tonal shifts.',
      },
      {
        id: 'grayscale', type: 'toggle', label: 'Black and white', effect: 'slight',
        desc: 'Converts to grayscale (and a 1-channel JPEG with mozjpeg). Discards the colour channels and the camera’s colour-processing signature; the pattern in brightness remains.',
      },
      {
        id: 'flip', type: 'toggle', label: 'Mirror horizontally', effect: 'slight',
        desc: 'Flips the image left to right. Defeats direct side-by-side matching, but forensic tools routinely test mirrored versions, so on its own it does very little. Reverses any text in the photo.',
      },
    ],
  },
  {
    title: 'Encoding',
    blurb: 'How the clean pixels are written back to a JPEG. These change the look, size and compression signature, not the metadata (there is none left by this point).',
    options: [
      {
        id: 'encoder', type: 'select', label: 'Encoder', effect: 'none',
        choices: [['mozjpeg', 'mozjpeg (built in, all options)'], ['browser', 'Browser’s own JPEG encoder']],
        desc: 'mozjpeg runs inside this page and gives the same result in every browser. The browser’s encoder is simpler and ignores the subsampling, table, progressive and smoothing settings.',
      },
      {
        id: 'quality', type: 'range', label: 'Quality', effect: 'slight', min: 50, max: 100, step: 1, fmt: (v) => `${v}`,
        desc: 'Lower values compress harder and erase more fine detail, including leftover sensor noise, but add visible blockiness. 90–95 looks the same as the original.',
      },
      {
        id: 'subsampling', type: 'select', label: 'Chroma subsampling', effect: 'none', moz: true,
        choices: [['420', '4:2:0 (standard)'], ['444', '4:4:4 (full colour detail)']],
        desc: '4:2:0 stores colour at half resolution, as almost every camera and website does. 4:4:4 keeps full colour detail in a bigger file. Fingerprints live mostly in brightness, so this barely matters for them.',
      },
      {
        id: 'quantTable', type: 'select', label: 'Quantization tables', effect: 'none', moz: true,
        choices: [['0', 'Standard (libjpeg / JPEG spec)'], ['3', 'ImageMagick-tuned (mozjpeg default)'], ['2', 'MS-SSIM tuned'], ['1', 'Flat']],
        desc: 'The compression tables written into the file. A camera’s own tables can point to its make and model; any choice here replaces them. “Standard” is what most software writes, so the file looks like millions of others.',
      },
      {
        id: 'progressive', type: 'toggle', label: 'Progressive JPEG', effect: 'none', moz: true,
        desc: 'Progressive files load blurry-to-sharp; baseline files load top-to-bottom, which is what cameras and phones write.',
      },
      {
        id: 'smoothing', type: 'toggle', label: 'mozjpeg smoothing', effect: 'helps', moz: true,
        param: { id: 'smoothingAmt', min: 1, max: 100, step: 1, fmt: (v) => `${v}` },
        desc: 'mozjpeg’s pre-compression smoothing filter, made for cleaning noisy or dithered images. Removes fine noise much like blur does; mild at low values.',
      },
      {
        id: 'passes', type: 'range', label: 'Extra recompression passes', effect: 'slight', min: 0, max: 3, step: 1, fmt: (v) => `${v}`,
        desc: 'Decodes and re-encodes the result this many more times. Each round erodes a little more fine detail; the gain drops off after one or two.',
      },
      {
        id: 'jfif', type: 'toggle', label: 'Write JFIF header', effect: 'none',
        desc: 'The standard 18-byte header (format version and pixel aspect ratio). Contains nothing about you. Leaving it out gives a valid but slightly unusual file.',
      },
    ],
  },
  {
    title: 'Reports',
    blurb: '',
    options: [
      {
        id: 'inspectOriginal', type: 'toggle', label: 'Show what was in the original', effect: 'none',
        desc: 'Lists the metadata found in your file: camera and lens, serial numbers, GPS position, dates, software, thumbnails, extra images, appended video, so you can see what was removed.',
      },
      {
        id: 'verify', type: 'toggle', label: 'Check the result', effect: 'none',
        desc: 'Re-reads the cleaned file, lists every block in it, and confirms there is no EXIF, XMP, IPTC, ICC, C2PA, comment, thumbnail or trailing data, and that it decodes as an image.',
      },
    ],
  },
];

const PRESETS = {
  metadata: {
    label: 'Metadata only', title: 'No pixel changes, just the rebuild',
    values: { downscale: false, crop: false, rotate: false, blur: false, noise: false, jitter: false, grayscale: false, flip: false, quality: 95, smoothing: false, passes: 0 },
  },
  balanced: {
    label: 'Balanced', title: 'Clean file, light fingerprint degradation, looks the same',
    values: { downscale: true, downscalePct: 85, crop: true, cropMax: 8, rotate: false, blur: true, blurSigma: 0.6, noise: true, noiseSigma: 1.5, jitter: false, grayscale: false, flip: false, quality: 92, smoothing: false, passes: 0 },
  },
  maximum: {
    label: 'Maximum', title: 'Strongest degradation, visibly softer',
    values: { downscale: true, downscalePct: 60, crop: true, cropMax: 16, rotate: true, rotateMax: 0.7, blur: true, blurSigma: 1.0, noise: true, noiseSigma: 3, jitter: true, grayscale: false, flip: false, quality: 88, smoothing: true, smoothingAmt: 15, passes: 1 },
  },
};

const DEFAULTS = {
  downscale: true, downscalePct: 85, crop: true, cropMax: 8, rotate: false, rotateMax: 0.5,
  blur: true, blurSigma: 0.6, noise: true, noiseSigma: 1.5, jitter: false, grayscale: false, flip: false,
  encoder: 'mozjpeg', quality: 92, subsampling: '420', quantTable: '0', progressive: false,
  smoothing: false, smoothingAmt: 10, passes: 0, jfif: true, inspectOriginal: true, verify: true,
};

// ---------- Build the options panel ----------

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid) e.append(kid);
  return e;
};

const form = $('#options');
const fmtById = {};

function rangeControl(id, p) {
  fmtById[id] = p.fmt;
  const input = el('input', { type: 'range', id, name: id, min: p.min, max: p.max, step: p.step });
  const out = el('output', { for: id, id: id + 'Out' });
  input.addEventListener('input', () => { out.textContent = p.fmt(input.value); });
  return el('div', { class: 'opt-control' }, input, out);
}

function buildOptions() {
  for (const g of GROUPS) {
    const sec = el('fieldset', { class: 'group' }, el('legend', { text: g.title }));
    if (g.blurb) sec.append(el('p', { class: 'group-blurb', text: g.blurb }));
    for (const o of g.options) {
      const head = el('div', { class: 'opt-head' });
      if (o.type === 'toggle') {
        head.append(el('label', { class: 'switch' }, el('input', { type: 'checkbox', id: o.id, name: o.id }), el('span', { 'aria-hidden': 'true' })));
        head.append(el('label', { class: 'opt-label', for: o.id, text: o.label }));
      } else {
        head.append(el('label', { class: 'opt-label', for: o.id, text: o.label }));
      }
      head.append(el('span', { class: `badge ${o.effect}`, title: EFFECT_TITLE[o.effect], text: EFFECT[o.effect] }));
      const box = el('div', { class: 'opt', 'data-id': o.id, 'data-moz': o.moz ? '1' : null }, head);
      if (o.type === 'toggle' && o.param) box.append(rangeControl(o.param.id, o.param));
      if (o.type === 'range') box.append(rangeControl(o.id, o));
      if (o.type === 'select') {
        const sel = el('select', { id: o.id, name: o.id }, o.choices.map(([v, t]) => el('option', { value: v, text: t })));
        box.append(el('div', { class: 'opt-control' }, sel));
      }
      box.append(el('p', { class: 'opt-desc', text: o.desc }));
      if (o.moz) box.append(el('p', { class: 'opt-note', text: 'Only applies with the mozjpeg encoder.' }));
      sec.append(box);
    }
    form.append(sec);
  }

  const presetBar = $('#presets');
  for (const [key, p] of Object.entries(PRESETS)) {
    presetBar.append(el('button', { type: 'button', class: 'preset', 'data-preset': key, title: p.title, text: p.label, onclick: () => applyPreset(key) }));
  }

  form.addEventListener('input', (e) => { if (!e.isTrusted) return; markPreset(null); refreshStates(); saveSettings(); });
  form.addEventListener('change', () => { refreshStates(); saveSettings(); });
}

function setValues(values) {
  for (const [k, v] of Object.entries(values)) {
    const input = document.getElementById(k);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = !!v;
    else input.value = String(v);
    const out = document.getElementById(k + 'Out');
    if (out && fmtById[k]) out.textContent = fmtById[k](input.value);
  }
  refreshStates();
}

function readSettings() {
  const s = {};
  for (const k of Object.keys(DEFAULTS)) {
    const input = document.getElementById(k);
    if (!input) continue;
    s[k] = input.type === 'checkbox' ? input.checked : input.type === 'range' ? parseFloat(input.value) : input.value;
  }
  return s;
}

function refreshStates() {
  const s = readSettings();
  for (const box of form.querySelectorAll('.opt')) {
    const id = box.dataset.id;
    const input = document.getElementById(id);
    const isOn = input?.type !== 'checkbox' || input.checked;
    box.classList.toggle('off', !isOn);
    const mozOnly = box.dataset.moz === '1';
    box.classList.toggle('disabled', mozOnly && s.encoder !== 'mozjpeg');
  }
}

function applyPreset(key) {
  setValues(PRESETS[key].values);
  markPreset(key);
  saveSettings();
}

function markPreset(key) {
  for (const b of document.querySelectorAll('.preset')) b.classList.toggle('active', b.dataset.preset === key);
  try { localStorage.setItem('scrubber.preset', key || ''); } catch { /* storage unavailable */ }
}

function saveSettings() {
  try { localStorage.setItem('scrubber.settings', JSON.stringify(readSettings())); } catch { /* storage unavailable */ }
}

function loadSettings() {
  let saved = null, preset = 'balanced';
  try {
    saved = JSON.parse(localStorage.getItem('scrubber.settings') || 'null');
    const p = localStorage.getItem('scrubber.preset');
    if (p !== null) preset = p;
  } catch { /* storage unavailable */ }
  setValues({ ...DEFAULTS, ...(saved || {}) });
  markPreset(saved ? preset || null : 'balanced');
}

// ---------- Processing pipeline ----------

let mozEncode = null;
async function getMozEncoder() {
  if (!mozEncode) mozEncode = (await import('../vendor/jsquash-jpeg/encode.js')).default;
  return mozEncode;
}

async function encodeJpeg(img, s, notes) {
  if (s.encoder === 'mozjpeg') {
    try {
      const enc = await getMozEncoder();
      const buf = await enc(img, {
        quality: s.quality, baseline: !s.progressive, arithmetic: false, progressive: s.progressive,
        optimize_coding: true, smoothing: s.smoothing ? s.smoothingAmt : 0,
        color_space: s.grayscale ? 1 : 3, quant_table: parseInt(s.quantTable, 10),
        trellis_multipass: false, trellis_opt_zero: false, trellis_opt_table: false, trellis_loops: 1,
        auto_subsample: false, chroma_subsample: s.subsampling === '444' ? 1 : 2,
        separate_chroma_quality: false, chroma_quality: s.quality,
      });
      return new Uint8Array(buf);
    } catch (err) {
      console.error(err);
      if (!notes.includes('fallback')) notes.push('fallback');
    }
  }
  const canvas = putPixels(img);
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Browser could not encode JPEG'))), 'image/jpeg', s.quality / 100));
  return new Uint8Array(await blob.arrayBuffer());
}

async function decodeToBitmap(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image', colorSpaceConversion: 'default' });
  } catch {
    // Fallback through <img> for browsers with partial createImageBitmap support.
    const url = URL.createObjectURL(blob);
    try {
      const im = new Image();
      im.decoding = 'async';
      im.src = url;
      await im.decode();
      return im;
    } finally { URL.revokeObjectURL(url); }
  }
}

const tick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

const usedNames = new Set();
function randomName() {
  let name;
  do {
    const n = new Uint32Array(1);
    crypto.getRandomValues(n);
    name = String(n[0] % 100000).padStart(5, '0') + '_cleaned.jpg';
  } while (usedNames.has(name));
  usedNames.add(name);
  return name;
}

async function processFile(file, s, status) {
  const rnd = makeRandom();
  const applied = [];
  const notes = [];

  status('Reading file…');
  const inputBytes = new Uint8Array(await file.arrayBuffer());
  const isJpeg = inputBytes[0] === 0xFF && inputBytes[1] === 0xD8;
  const original = isJpeg ? inspect(inputBytes) : null;

  status('Decoding to raw pixels…'); await tick();
  const bitmap = await decodeToBitmap(file);
  let canvas = fromBitmap(bitmap);
  const origDims = [canvas.width, canvas.height];
  if (bitmap.close) bitmap.close();
  applied.push(`Decoded to raw pixels ${origDims[0]}×${origDims[1]} (rotation baked in, colours converted to sRGB); the original file is discarded`);

  if (s.crop) {
    const r = cropRandom(canvas, s.cropMax, rnd);
    canvas = r.canvas;
    if (r.crop) applied.push(`Cropped ${r.crop.t}/${r.crop.r}/${r.crop.b}/${r.crop.l}px (top/right/bottom/left)`);
  }
  if (s.rotate) {
    const mag = s.rotateMax * (0.4 + 0.6 * rnd());
    const deg = (rnd() < 0.5 ? -1 : 1) * mag;
    canvas = rotateCover(canvas, deg);
    applied.push(`Rotated ${deg > 0 ? '+' : ''}${deg.toFixed(2)}° with cover zoom`);
  }
  if (s.flip) { canvas = flipHorizontal(canvas); applied.push('Mirrored horizontally'); }
  if (s.downscale && s.downscalePct < 100) {
    status('Downscaling…'); await tick();
    const before = `${canvas.width}×${canvas.height}`;
    canvas = resize(canvas, s.downscalePct / 100);
    applied.push(`Downscaled to ${s.downscalePct}% (${before} → ${canvas.width}×${canvas.height})`);
  }

  let img = getPixels(canvas);
  canvas.width = canvas.height = 1; // free memory
  if (s.blur) { status('Denoising…'); await tick(); gaussianBlur(img, s.blurSigma); applied.push(`Gaussian blur ${s.blurSigma.toFixed(1)}px`); }
  if (s.grayscale) { grayscale(img); applied.push('Converted to black and white'); }
  if (s.jitter) {
    const j = jitter(img, rnd);
    const pct = (v) => `${v > 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
    applied.push(`Brightness ${pct(j.bright)}, contrast ${pct(j.contrast)}`);
  }
  if (s.noise) { status('Adding grain…'); await tick(); addNoise(img, s.noiseSigma, rnd); applied.push(`Added grain (σ ${s.noiseSigma.toFixed(1)} levels)`); }

  status('Encoding JPEG…'); await tick();
  let bytes = await encodeJpeg(img, s, notes);
  for (let p = 0; p < s.passes; p++) {
    status(`Recompression pass ${p + 1}/${s.passes}…`); await tick();
    const bm = await decodeToBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const c = fromBitmap(bm);
    if (bm.close) bm.close();
    img = getPixels(c);
    bytes = await encodeJpeg(img, s, notes);
  }
  const usedMoz = s.encoder === 'mozjpeg' && !notes.includes('fallback');
  const tableName = { 0: 'standard', 1: 'flat', 2: 'MS-SSIM', 3: 'ImageMagick' }[s.quantTable];
  applied.push(usedMoz
    ? `Encoded with mozjpeg, quality ${s.quality}, ${s.grayscale ? 'grayscale' : s.subsampling === '444' ? '4:4:4' : '4:2:0'}, ${tableName} tables, ${s.progressive ? 'progressive' : 'baseline'}${s.smoothing ? `, smoothing ${s.smoothingAmt}` : ''}`
    : `Encoded with the browser's JPEG encoder, quality ${s.quality}${s.encoder === 'mozjpeg' ? ' (mozjpeg failed to load)' : ''}`);
  if (s.passes) applied.push(`${s.passes} extra recompression pass${s.passes > 1 ? 'es' : ''}`);

  status('Rebuilding file structure…');
  bytes = sanitize(bytes, { jfif: s.jfif });
  applied.push(`Rebuilt the file keeping only image data${s.jfif ? ' + a standard JFIF header' : ''}`);

  let check = null;
  if (s.verify) {
    status('Checking result…'); await tick();
    check = verify(bytes);
    try {
      const bm = await decodeToBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      check.checks.push({ ok: true, text: `Decodes correctly as a ${bm.width}×${bm.height} image` });
      if (bm.close) bm.close();
    } catch {
      check.checks.push({ ok: false, text: 'The browser could not decode the result' });
      check.ok = false;
    }
  }

  const outFrame = check ? check.report.frame : inspect(bytes).frame;
  return { inputBytes, original, isJpeg, bytes, applied, check, origDims, outFrame, settings: s };
}

// ---------- Results UI ----------

const results = $('#results');
const jobs = [];

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function renderOriginal(r) {
  const box = el('details', { class: 'report', open: true }, el('summary', { text: 'What was in the original' }));
  if (!r.isJpeg) {
    box.append(el('p', { class: 'muted', text: 'Not a JPEG, so the block-by-block listing is skipped. The pixel rebuild still leaves all of its metadata behind.' }));
    return box;
  }
  const o = r.original;
  if (o.findings.length) {
    const dl = el('dl', { class: 'findings' });
    for (const f of o.findings) dl.append(el('dt', { text: f.label }), el('dd', { class: f.danger ? 'danger' : '', text: f.value }));
    box.append(dl);
  }
  const extra = o.blocks.filter((b) => b.kind !== 'jfif');
  if (extra.length) {
    const ul = el('ul', { class: 'blocks' });
    for (const b of o.blocks) {
      const li = el('li', {}, el('span', { class: 'blk-name', text: b.label }), el('span', { class: 'blk-size', text: `${b.marker} · ${fmtBytes(b.size)}` }));
      if (b.detail?.length) li.append(el('div', { class: 'blk-detail', text: b.detail.join('\n') }));
      ul.append(li);
    }
    box.append(el('h4', { text: 'Blocks in the file' }), ul);
  } else if (!o.findings.length) {
    box.append(el('p', { class: 'muted', text: 'No metadata blocks found beyond a basic header.' }));
  }
  const f = o.frame;
  box.append(el('p', { class: 'muted', text: `Compression: ${f.process || '?'}, ${f.sampling || '?'}, ${f.quantTables} quantization table(s)${f.qualityEstimate ? `, about quality ${f.qualityEstimate}` : ''}. These tables are replaced in the output.` }));
  return box;
}

function renderCheck(r) {
  const c = r.check;
  const box = el('details', { class: `report check ${c.ok ? 'pass' : 'fail'}`, open: true },
    el('summary', { text: c.ok ? 'Check the result: clean' : 'Check the result: problem found' }));
  const ul = el('ul', { class: 'checks' });
  for (const k of c.checks) ul.append(el('li', { class: k.ok ? 'ok' : 'bad', text: k.text }));
  box.append(ul);
  const segs = c.report.segments.filter((s) => s.marker !== -1).map((s) => s.name);
  const counts = {};
  for (const n of segs) counts[n] = (counts[n] || 0) + 1;
  const structure = ['SOI', ...Object.entries(counts).map(([n, k]) => (k > 1 ? `${n}×${k}` : n)), 'EOI'].join(' · ');
  const f = c.report.frame;
  box.append(
    el('p', { class: 'muted', text: `Everything in the file: ${structure}` }),
    el('p', { class: 'muted', text: `${f.width}×${f.height}, ${f.process}, ${f.sampling}${f.qualityEstimate ? `, tables equivalent to quality ≈${f.qualityEstimate}` : ''}` }),
  );
  return box;
}

function renderResult(job) {
  const r = job.result;
  const card = job.card;
  card.replaceChildren();
  if (job.urls) job.urls.forEach((u) => URL.revokeObjectURL(u));
  const blob = new Blob([r.bytes], { type: 'image/jpeg' });
  const outUrl = URL.createObjectURL(blob);
  const inUrl = URL.createObjectURL(job.file);
  job.urls = [outUrl, inUrl];
  const name = job.name;

  const outDims = `${r.outFrame.width}×${r.outFrame.height}`;
  card.append(
    el('div', { class: 'card-head' },
      el('div', {},
        el('div', { class: 'out-name', text: name }),
        el('div', { class: 'muted small', text: `from ${job.file.name}` })),
      el('div', { class: 'card-actions' },
        el('a', { class: 'btn primary', href: outUrl, download: name, text: 'Download' }),
        el('button', { class: 'btn', type: 'button', text: 'Re-run with current settings', onclick: () => runJob(job, true) }),
        el('button', { class: 'btn ghost', type: 'button', text: 'Remove', onclick: () => removeJob(job) }))),
    el('div', { class: 'previews' },
      el('figure', {}, el('img', { src: inUrl, alt: 'Original' }), el('figcaption', { text: `Original · ${r.origDims.join('×')} · ${fmtBytes(r.inputBytes.length)}` })),
      el('figure', {}, el('img', { src: outUrl, alt: 'Cleaned' }), el('figcaption', { text: `Cleaned · ${outDims} · ${fmtBytes(r.bytes.length)}` }))),
    el('details', { class: 'report', open: true }, el('summary', { text: 'What was done' }), el('ol', { class: 'applied' }, r.applied.map((a) => el('li', { text: a })))),
  );
  if (r.settings.inspectOriginal) card.append(renderOriginal(r));
  if (r.check) card.append(renderCheck(r));
  updateBulk();
}

async function runJob(job, rename) {
  if (rename) { usedNames.delete(job.name); job.name = randomName(); }
  const s = readSettings();
  const statusLine = el('div', { class: 'status' }, el('span', { class: 'spinner' }), el('span', { text: 'Starting…' }));
  job.card.classList.add('busy');
  job.card.prepend(statusLine);
  try {
    job.result = await processFile(job.file, s, (t) => { statusLine.lastChild.textContent = t; });
    renderResult(job);
  } catch (err) {
    console.error(err);
    job.card.replaceChildren(el('div', { class: 'error' },
      el('strong', { text: `Couldn’t process ${job.file.name}. ` }),
      el('span', { text: /decode|source image|InvalidState|EncodingError/i.test(String(err)) ? 'This browser can’t decode that image format.' : String(err.message || err) }),
      el('button', { class: 'btn ghost', type: 'button', text: 'Remove', onclick: () => removeJob(job) })));
  } finally {
    job.card.classList.remove('busy');
    statusLine.remove();
  }
}

function removeJob(job) {
  if (job.urls) job.urls.forEach((u) => URL.revokeObjectURL(u));
  usedNames.delete(job.name);
  job.card.remove();
  jobs.splice(jobs.indexOf(job), 1);
  updateBulk();
}

function updateBulk() {
  const bulk = $('#bulk');
  const done = jobs.filter((j) => j.result);
  bulk.hidden = done.length < 2;
}

$('#downloadAll').addEventListener('click', async () => {
  for (const j of jobs) {
    if (!j.result) continue;
    const a = el('a', { href: j.urls[0], download: j.name });
    document.body.append(a); a.click(); a.remove();
    await new Promise((r) => setTimeout(r, 350));
  }
});
$('#clearAll').addEventListener('click', () => { [...jobs].forEach(removeJob); });

async function addFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|avif|gif|bmp|tiff?)$/i.test(f.name));
  for (const file of list) {
    const job = { file, name: randomName(), card: el('article', { class: 'card' }) };
    jobs.push(job);
    results.prepend(job.card);
  }
  for (const job of jobs.filter((j) => !j.result && !j.running)) {
    job.running = true;
    await runJob(job, false);
    job.running = false;
  }
}

// ---------- Drop zone ----------

const drop = $('#drop');
const fileInput = $('#file');
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('hover'); }));
['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || e.target === document.documentElement) drop.classList.remove('hover'); }));
document.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) addFiles(files);
});

form.addEventListener('submit', (e) => e.preventDefault());
buildOptions();
loadSettings();
// Warm up the encoder so the first file doesn't wait on it.
getMozEncoder().catch(() => {});
