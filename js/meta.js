// Full metadata listing via ExifTool (compiled to WebAssembly, runs locally),
// plus the raw JPEG block structure. Falls back to the built-in reader if ExifTool can't load.
import { inspect } from './jpeg.js';

const WASM_URL = new URL('../vendor/exiftool/zeroperl.wasm', import.meta.url);
let modPromise = null;
let queue = Promise.resolve();

export function loadExifTool() {
  if (!modPromise) {
    modPromise = import('../vendor/exiftool/exiftool.js').then(async (m) => {
      // Run once on a tiny file so the 25 MB engine is compiled before the first real photo.
      await m.parseMetadata({ name: 'warm.jpg', data: new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]) }, { args: ['-json'], fetch: () => fetch(WASM_URL) });
      return m;
    });
    modPromise.catch(() => { modPromise = null; });
  }
  return modPromise;
}

// ExifTool keeps one interpreter, so calls must not overlap.
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

const FILE_BASICS = new Set(['FileType', 'FileTypeExtension', 'MIMEType', 'ImageWidth', 'ImageHeight', 'EncodingProcess', 'BitsPerSample', 'ColorComponents', 'YCbCrSubSampling']);
const HIDE = (key) => key === 'SourceFile' || key === 'ExifTool:ExifToolVersion' || key.startsWith('File:System:');

export async function exiftoolFields(bytes, name) {
  const m = await loadExifTool();
  const ext = (name.match(/\.([A-Za-z0-9]{1,5})$/) || [, 'jpg'])[1];
  const res = await serial(() => m.parseMetadata({ name: `image.${ext}`, data: bytes }, {
    args: ['-json', '-a', '-u', '-G0:1', '-ee3'],
    fetch: () => fetch(WASM_URL),
    transform: (d) => JSON.parse(d),
  }));
  if (!res.success) throw new Error(res.error || 'ExifTool failed');
  const obj = res.data[0] || {};
  const fields = [];
  for (const [key, raw] of Object.entries(obj)) {
    if (HIDE(key)) continue;
    const parts = key.split(':');
    const tag = parts.pop();
    let group = parts.join(':') || 'Other';
    // ExifTool files a few metadata-derived values under "File"; move them where they belong.
    if (group === 'File' && !FILE_BASICS.has(tag)) group = tag === 'Comment' ? 'Comment' : 'File:meta';
    let value = raw;
    if (Array.isArray(value)) value = value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)).join(', ');
    else if (value && typeof value === 'object') value = JSON.stringify(value);
    fields.push({ group, tag, value: String(value) });
  }
  return fields;
}

const fmtSize = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);

// Raw block list from our own parser: shows every segment, including unknown ones and trailing data.
export function structureFields(bytes) {
  if (!(bytes[0] === 0xFF && bytes[1] === 0xD8)) return [];
  const r = inspect(bytes);
  const out = [];
  const counts = {};
  for (const s of r.segments) {
    const n = s.marker === -1 ? 'scan data' : s.name;
    counts[n] = (counts[n] || 0) + 1;
  }
  for (const b of r.blocks) {
    out.push({ group: 'Blocks', tag: b.label, value: `${b.marker}, ${fmtSize(b.size)}${b.detail?.length ? ' · ' + b.detail.join('; ') : ''}` });
  }
  const order = ['SOI', ...Object.keys(counts).map((k) => (counts[k] > 1 ? `${k}×${counts[k]}` : k)), 'EOI'];
  out.push({ group: 'Blocks', tag: 'Full layout', value: order.join(' · ') });
  out.push({ group: 'Blocks', tag: 'Bytes after end of image', value: r.trailing ? `${fmtSize(r.trailing)} (hidden data)` : 'none' });
  return out;
}

// Built-in fallback when ExifTool isn't available.
function fallbackFields(bytes) {
  if (!(bytes[0] === 0xFF && bytes[1] === 0xD8)) return [];
  const r = inspect(bytes);
  return r.findings.map((f) => ({ group: 'EXIF', tag: f.label, value: f.value }));
}

export async function readAll(bytes, name) {
  let fields, engine = 'ExifTool 13.42';
  try {
    fields = await exiftoolFields(bytes, name);
  } catch (err) {
    console.error(err);
    fields = fallbackFields(bytes);
    engine = 'built-in reader (ExifTool could not load)';
  }
  return { fields: [...fields, ...structureFields(bytes)], engine };
}

// ---- presentation helpers ----

const GROUP_NAMES = {
  File: 'File basics',
  'File:meta': 'Derived from metadata',
  Comment: 'Comment',
  JFIF: 'JFIF header',
  'EXIF:IFD0': 'EXIF · main',
  'EXIF:ExifIFD': 'EXIF · camera & capture',
  'EXIF:GPS': 'EXIF · GPS location',
  'EXIF:IFD1': 'EXIF · embedded thumbnail',
  'EXIF:InteropIFD': 'EXIF · interoperability',
  'EXIF:SubIFD': 'EXIF · sub-image',
  IPTC: 'IPTC (captions, credits, places)',
  Photoshop: 'Photoshop',
  'ICC_Profile:ICC-header': 'ICC colour profile · header',
  ICC_Profile: 'ICC colour profile',
  'ICC_Profile:ICC-meas': 'ICC colour profile · measurement',
  'ICC_Profile:ICC-view': 'ICC colour profile · viewing conditions',
  MPF: 'MPF (extra images)',
  Composite: 'Calculated by ExifTool (not stored in the file)',
  ExifTool: 'ExifTool notes',
  Blocks: 'Raw file blocks',
  Computer: 'On your computer (outside the file)',
};

export function groupName(g) {
  if (GROUP_NAMES[g]) return GROUP_NAMES[g];
  if (g.startsWith('MakerNotes')) return `MakerNotes · ${g.split(':')[1] || 'manufacturer'} (private camera data)`;
  if (g.startsWith('XMP:XMP-')) return `XMP · ${g.slice(8)}`;
  if (g.startsWith('ICC_Profile:ICC-')) return `ICC colour profile · ${g.slice(16)}`;
  if (g.startsWith('XMP')) return 'XMP';
  return g.replace(/:/g, ' · ');
}

export function tagName(t) {
  return t.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
}

const IDENTIFYING = /\b(GPS|Serial|Owner|Artist|Creator|Author|Copyright|By-?line|Credit|Contact|City|Country|Location|Sub-?location|Province|State|Make|Model|Lens|Software|Tool|Toolkit|Date|Created|Modify|Unique|Document|Instance|Comment|Caption|Description|Keywords|Title|Host|Email|Phone|URL|Camera ID|Internal|Thumbnail|Preview|Face|Person|Region|History|Offset Time|Time Zone|Coordinates|Altitude|Latitude|Longitude|Owner Name)\b/i;

export function isIdentifying(f) {
  if (!f.value || f.value === 'none') return false;
  if (f.group === 'File' || f.group === 'Computer') return false;
  if (f.group === 'Blocks') return /after end/i.test(f.tag) || !/^(JFIF|Full layout)/.test(f.tag);
  if (f.group.startsWith('MakerNotes') || f.group === 'EXIF:GPS' || f.group === 'Comment') return true;
  const name = tagName(f.tag);
  // Colour-profile fields are generic except dates and device names.
  if (f.group.startsWith('ICC_Profile')) return /\b(Date|Device (Manufacturer|Model))\b/i.test(name);
  if (f.group === 'Composite') return /\bGPS\b|Lens|Date|Serial/i.test(name);
  return IDENTIFYING.test(name);
}

// Fields that are actual metadata (not basic image properties or our structure view).
export function metadataCount(fields) {
  return fields.filter((f) => !['File', 'Composite', 'Blocks', 'Computer', 'ExifTool'].includes(f.group)).length;
}
