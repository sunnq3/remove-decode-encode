// JPEG structure tools: segment parser, metadata reader, sanitizer, verifier.
// Everything works on Uint8Array and runs locally.

const SOF_MARKERS = new Set([0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF]);
// Segments that carry image data and must be kept. Everything else is dropped.
const KEEP_MARKERS = new Set([0xDB /* DQT */, 0xC4 /* DHT */, 0xCC /* DAC */, 0xDD /* DRI */, 0xDA /* SOS */, ...SOF_MARKERS]);

const ascii = (b, start, len) => {
  let s = '';
  for (let i = start; i < start + len && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};
const startsWith = (b, str) => ascii(b, 0, str.length) === str;

export function markerName(m) {
  if (m === 0xD8) return 'SOI';
  if (m === 0xD9) return 'EOI';
  if (m === 0xDA) return 'SOS';
  if (m === 0xDB) return 'DQT';
  if (m === 0xC4) return 'DHT';
  if (m === 0xDD) return 'DRI';
  if (m === 0xFE) return 'COM';
  if (m === 0xCC) return 'DAC';
  if (SOF_MARKERS.has(m)) return 'SOF' + (m - 0xC0);
  if (m >= 0xE0 && m <= 0xEF) return 'APP' + (m - 0xE0);
  if (m >= 0xD0 && m <= 0xD7) return 'RST' + (m - 0xD0);
  return '0x' + m.toString(16).toUpperCase();
}

// Identify what an APPn / COM segment actually is.
export function classify(seg) {
  const { marker: m, data } = seg;
  if (m === 0xFE) return { kind: 'comment', label: 'Comment (COM)' };
  if (m === 0xE0) {
    if (startsWith(data, 'JFIF\0')) return { kind: 'jfif', label: 'JFIF header' };
    if (startsWith(data, 'JFXX\0')) return { kind: 'thumbnail', label: 'JFIF extension thumbnail' };
  }
  if (m === 0xE1) {
    if (startsWith(data, 'Exif\0')) return { kind: 'exif', label: 'EXIF' };
    if (startsWith(data, 'http://ns.adobe.com/xap/1.0/\0')) return { kind: 'xmp', label: 'XMP' };
    if (startsWith(data, 'http://ns.adobe.com/xmp/extension/\0')) return { kind: 'xmp', label: 'Extended XMP' };
  }
  if (m === 0xE2) {
    if (startsWith(data, 'ICC_PROFILE\0')) return { kind: 'icc', label: 'ICC colour profile' };
    if (startsWith(data, 'MPF\0')) return { kind: 'mpf', label: 'MPF (multi-picture: extra images / depth maps)' };
    if (startsWith(data, 'FPXR\0')) return { kind: 'other', label: 'FlashPix data' };
  }
  if (m === 0xEB && startsWith(data, 'JP')) return { kind: 'c2pa', label: 'JUMBF / C2PA content credentials' };
  if (m === 0xED) return { kind: 'iptc', label: 'Photoshop / IPTC' };
  if (m === 0xEE && startsWith(data, 'Adobe')) return { kind: 'adobe', label: 'Adobe APP14' };
  if (m === 0xEC && startsWith(data, 'Ducky')) return { kind: 'other', label: 'Photoshop "Save for Web" (Ducky)' };
  if (m >= 0xE0 && m <= 0xEF) return { kind: 'other', label: `Unknown ${markerName(m)} block` };
  return { kind: 'image', label: markerName(m) };
}

// Walk the file. Returns segments in order, including entropy-coded scan data.
export function parseSegments(bytes) {
  const n = bytes.length;
  const out = { valid: false, segments: [], eoi: -1, trailing: 0, error: null };
  if (n < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
    out.error = 'Not a JPEG (no SOI marker).';
    return out;
  }
  let i = 2;
  while (i < n) {
    if (bytes[i] !== 0xFF) { out.error = `Unexpected byte at offset ${i}.`; break; }
    while (i < n && bytes[i] === 0xFF) i++; // fill bytes
    if (i >= n) break;
    const m = bytes[i];
    const start = i - 1;
    i++;
    if (m === 0xD9) { out.eoi = start; out.valid = true; break; }
    if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) {
      out.segments.push({ marker: m, name: markerName(m), offset: start, length: 2, data: new Uint8Array(0), raw: bytes.subarray(start, start + 2) });
      continue;
    }
    if (i + 2 > n) { out.error = 'Truncated segment header.'; break; }
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > n) { out.error = `Bad segment length at offset ${start}.`; break; }
    const seg = { marker: m, name: markerName(m), offset: start, length: len + 2, data: bytes.subarray(i + 2, i + len), raw: bytes.subarray(start, i + len) };
    out.segments.push(seg);
    i += len;
    if (m === 0xDA) {
      // Entropy-coded data runs until a marker that is not a stuffed 0x00 or a restart marker.
      let j = i;
      while (j < n) {
        if (bytes[j] === 0xFF && j + 1 < n) {
          const nx = bytes[j + 1];
          if (nx === 0x00 || (nx >= 0xD0 && nx <= 0xD7)) { j += 2; continue; }
          if (nx === 0xFF) { j += 1; continue; }
          break;
        }
        j++;
      }
      out.segments.push({ marker: -1, name: 'scan data', offset: i, length: j - i, data: bytes.subarray(i, j), raw: bytes.subarray(i, j) });
      i = j;
    }
  }
  if (out.eoi >= 0) out.trailing = n - (out.eoi + 2);
  return out;
}

// ---------- EXIF (TIFF) reader ----------

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
const IFD0_TAGS = {
  0x010F: 'Camera make', 0x0110: 'Camera model', 0x0131: 'Software', 0x0132: 'Modified date',
  0x013B: 'Artist', 0x8298: 'Copyright', 0x0112: 'Orientation', 0x010E: 'Description', 0x013C: 'Host computer',
};
const EXIF_TAGS = {
  0x9003: 'Date taken', 0x9004: 'Date digitized', 0x9010: 'Time zone offset', 0x9011: 'Time zone (taken)',
  0xA431: 'Camera serial number', 0xA433: 'Lens make', 0xA434: 'Lens model', 0xA435: 'Lens serial number',
  0xA430: 'Camera owner name', 0xA420: 'Unique image ID', 0x927C: 'MakerNote (manufacturer private data)',
  0xA002: 'Original width', 0xA003: 'Original height', 0x829A: 'Exposure time', 0x829D: 'F-number',
  0x8827: 'ISO', 0x920A: 'Focal length', 0x9286: 'User comment',
};
const GPS_TAGS = { 0x0002: 'lat', 0x0001: 'latRef', 0x0004: 'lon', 0x0003: 'lonRef', 0x0006: 'alt', 0x0005: 'altRef', 0x001D: 'gpsDate', 0x0007: 'gpsTime' };

function readTiff(tiff) {
  if (tiff.length < 8) return null;
  const le = tiff[0] === 0x49;
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (o) => dv.getUint16(o, le);
  const u32 = (o) => dv.getUint32(o, le);
  const s32 = (o) => dv.getInt32(o, le);

  function readValue(entryOff) {
    const type = u16(entryOff + 2);
    const count = u32(entryOff + 4);
    const size = (TYPE_SIZE[type] || 1) * count;
    const vo = size > 4 ? u32(entryOff + 8) : entryOff + 8;
    if (vo + size > tiff.length) return { type, count, size, value: null };
    let value;
    if (type === 2) value = ascii(tiff, vo, count).replace(/\0+$/, '').trim();
    else if (type === 3) value = count === 1 ? u16(vo) : Array.from({ length: Math.min(count, 16) }, (_, k) => u16(vo + 2 * k));
    else if (type === 4) value = count === 1 ? u32(vo) : Array.from({ length: Math.min(count, 16) }, (_, k) => u32(vo + 4 * k));
    else if (type === 5 || type === 10) {
      const rd = (o) => (type === 5 ? u32(o) : s32(o));
      const arr = Array.from({ length: Math.min(count, 8) }, (_, k) => {
        const den = rd(vo + 8 * k + 4);
        return den ? rd(vo + 8 * k) / den : 0;
      });
      value = count === 1 ? arr[0] : arr;
    } else if (type === 7 && count < 200) {
      value = ascii(tiff, vo, count).replace(/[^\x20-\x7E]/g, '').trim();
    } else value = null;
    return { type, count, size, value };
  }

  function readIfd(off) {
    const entries = new Map();
    if (!off || off + 2 > tiff.length) return { entries, next: 0 };
    const cnt = u16(off);
    for (let k = 0; k < cnt; k++) {
      const e = off + 2 + 12 * k;
      if (e + 12 > tiff.length) break;
      entries.set(u16(e), { ...readValue(e), raw: e });
    }
    const nextPos = off + 2 + 12 * cnt;
    const next = nextPos + 4 <= tiff.length ? u32(nextPos) : 0;
    return { entries, next, u32 };
  }

  const ifd0 = readIfd(u32(4));
  const findings = [];
  let thumbnail = 0;
  for (const [tag, label] of Object.entries(IFD0_TAGS)) {
    const e = ifd0.entries.get(+tag);
    if (e && e.value !== null && e.value !== '') findings.push({ label, value: String(e.value) });
  }
  const exifPtr = ifd0.entries.get(0x8769);
  if (exifPtr) {
    const exif = readIfd(exifPtr.value);
    for (const [tag, label] of Object.entries(EXIF_TAGS)) {
      const e = exif.entries.get(+tag);
      if (!e) continue;
      let v = e.value;
      if (+tag === 0x927C) v = `${e.size.toLocaleString()} bytes`;
      else if (+tag === 0x829A && typeof v === 'number') v = v < 1 ? `1/${Math.round(1 / v)} s` : `${v} s`;
      else if (+tag === 0x829D && typeof v === 'number') v = `f/${v.toFixed(1)}`;
      else if (+tag === 0x920A && typeof v === 'number') v = `${v.toFixed(1)} mm`;
      if (v !== null && v !== '') findings.push({ label, value: String(v) });
    }
  }
  const gpsPtr = ifd0.entries.get(0x8825);
  let gps = null;
  if (gpsPtr) {
    const g = readIfd(gpsPtr.value);
    const val = (t) => g.entries.get(t)?.value;
    const dms = (a) => (Array.isArray(a) ? a[0] + a[1] / 60 + a[2] / 3600 : null);
    const lat = dms(val(0x0002));
    const lon = dms(val(0x0004));
    if (lat !== null && lon !== null && (lat !== 0 || lon !== 0)) {
      gps = {
        lat: (val(0x0001) === 'S' ? -1 : 1) * lat,
        lon: (val(0x0003) === 'W' ? -1 : 1) * lon,
        alt: typeof val(0x0006) === 'number' ? val(0x0006) : null,
      };
      findings.push({ label: 'GPS position', value: `${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}`, danger: true });
      if (gps.alt !== null) findings.push({ label: 'GPS altitude', value: `${gps.alt.toFixed(1)} m`, danger: true });
    } else if (g.entries.size) {
      findings.push({ label: 'GPS block', value: `${g.entries.size} fields (no usable position)` });
    }
  }
  if (ifd0.next) {
    const ifd1 = readIfd(ifd0.next);
    const len = ifd1.entries.get(0x0202)?.value;
    if (len) { thumbnail = len; findings.push({ label: 'Embedded thumbnail', value: `${len.toLocaleString()} bytes (a small copy of the original photo)` }); }
  }
  return { findings, gps, thumbnail };
}

function iccDescription(data) {
  // data starts with "ICC_PROFILE\0" + seq + count
  const p = data.subarray(14);
  if (p.length < 132) return null;
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const count = dv.getUint32(128);
  for (let k = 0; k < count && 132 + 12 * k + 12 <= p.length; k++) {
    const o = 132 + 12 * k;
    if (ascii(p, o, 4) !== 'desc') continue;
    const off = dv.getUint32(o + 4);
    if (off + 12 > p.length) return null;
    const type = ascii(p, off, 4);
    if (type === 'desc') return ascii(p, off + 12, Math.min(dv.getUint32(off + 8), 80)).replace(/\0.*$/, '');
    if (type === 'mluc' && off + 28 <= p.length) {
      const len = dv.getUint32(off + 20);
      const so = off + dv.getUint32(off + 24);
      let s = '';
      for (let q = 0; q < len / 2 && so + 2 * q + 1 < p.length && q < 60; q++) s += String.fromCharCode(dv.getUint16(so + 2 * q));
      return s;
    }
  }
  return null;
}

// Standard (JPEG Annex K) luminance table, natural order is fine for averaging.
const STD_LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const STD_SUM = STD_LUMA.reduce((a, b) => a + b, 0);

function frameInfo(segments) {
  const info = { width: 0, height: 0, components: 0, sampling: '', process: '', qualityEstimate: null, quantTables: 0 };
  for (const s of segments) {
    if (SOF_MARKERS.has(s.marker)) {
      const d = s.data;
      info.height = (d[1] << 8) | d[2];
      info.width = (d[3] << 8) | d[4];
      info.components = d[5];
      info.process = s.marker === 0xC2 ? 'progressive' : s.marker === 0xC0 || s.marker === 0xC1 ? 'baseline' : s.name;
      if (info.components === 1) info.sampling = 'grayscale';
      else if (info.components >= 3) {
        const h = d[7] >> 4, v = d[7] & 15;
        const ch = d[10] >> 4, cv = d[10] & 15;
        const key = `${h / ch}x${v / cv}`;
        info.sampling = { '1x1': '4:4:4', '2x2': '4:2:0', '2x1': '4:2:2', '1x2': '4:4:0', '4x1': '4:1:1' }[key] || key;
      }
    }
    if (s.marker === 0xDB) {
      const d = s.data;
      let p = 0;
      while (p < d.length) {
        const pq = d[p] >> 4, tq = d[p] & 15;
        const sz = pq ? 128 : 64;
        info.quantTables++;
        if (tq === 0 && info.qualityEstimate === null && p + 1 + sz <= d.length) {
          let sum = 0;
          for (let k = 0; k < 64; k++) sum += pq ? (d[p + 1 + 2 * k] << 8) | d[p + 2 + 2 * k] : d[p + 1 + k];
          const scale = (sum / STD_SUM) * 100;
          const q = scale <= 100 ? (200 - scale) / 2 : 5000 / scale;
          info.qualityEstimate = Math.max(1, Math.min(100, Math.round(q)));
        }
        p += 1 + sz;
      }
    }
  }
  return info;
}

// Full report of what's inside a JPEG.
export function inspect(bytes) {
  const parsed = parseSegments(bytes);
  const report = { ...parsed, blocks: [], findings: [], frame: frameInfo(parsed.segments), gps: null, size: bytes.length };
  for (const seg of parsed.segments) {
    if (seg.marker < 0) continue;
    if (!(seg.marker >= 0xE0 && seg.marker <= 0xEF) && seg.marker !== 0xFE) continue;
    const c = classify(seg);
    const block = { ...c, marker: seg.name, size: seg.length };
    if (c.kind === 'exif') {
      const t = readTiff(seg.data.subarray(6));
      if (t) { report.findings.push(...t.findings); if (t.gps) report.gps = t.gps; }
    } else if (c.kind === 'xmp') {
      const text = ascii(seg.data, 0, Math.min(seg.data.length, 200000));
      const attrs = [];
      const re = /\b([A-Za-z][\w-]*:[A-Za-z][\w-]*)\s*=\s*["']([^"']{1,120})["']/g;
      let mm;
      while ((mm = re.exec(text)) && attrs.length < 14) {
        if (/^(xmlns|rdf|x):/.test(mm[1])) continue;
        attrs.push(`${mm[1]}="${mm[2]}"`);
      }
      // Element form: <dc:creator><rdf:Seq><rdf:li>Name</rdf:li>… or <xmp:CreatorTool>Tool</xmp:CreatorTool>
      const re2 = /<([A-Za-z][\w-]*:[A-Za-z][\w-]*)[^>]*>\s*(?:<rdf:(?:Seq|Bag|Alt)>\s*<rdf:li[^>]*>)?([^<]{1,120})(?=<)/g;
      while ((mm = re2.exec(text)) && attrs.length < 14) {
        if (/^(xmlns|rdf|x):/.test(mm[1]) || !mm[2].trim()) continue;
        attrs.push(`${mm[1]}: ${mm[2].trim()}`);
      }
      block.detail = attrs;
      if (/GPS|Location/i.test(text)) report.findings.push({ label: 'XMP location fields', value: 'present', danger: true });
      if (/MotionPhoto|MicroVideo/i.test(text)) report.findings.push({ label: 'Motion photo', value: 'XMP says a video clip is attached' });
    } else if (c.kind === 'icc') {
      const d = iccDescription(seg.data);
      if (d) block.detail = [`Profile: ${d}`];
    } else if (c.kind === 'comment') {
      block.detail = [ascii(seg.data, 0, Math.min(seg.data.length, 200)).replace(/[^\x20-\x7E]/g, '')];
    }
    report.blocks.push(block);
  }
  if (parsed.trailing > 0) {
    report.blocks.push({ kind: 'trailer', label: 'Data appended after the image end (EOI)', marker: '—', size: parsed.trailing, detail: ['Often a motion-photo video, depth map, or extra image'] });
  }
  return report;
}

// Minimal standard JFIF APP0: version 1.01, aspect ratio 1:1, no thumbnail.
const JFIF = new Uint8Array([0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);

// Rebuild the file keeping only what is needed to draw the image.
export function sanitize(bytes, { jfif = true } = {}) {
  const parsed = parseSegments(bytes);
  if (!parsed.valid) throw new Error('Encoder produced an unreadable JPEG: ' + (parsed.error || 'no EOI'));
  const parts = [new Uint8Array([0xFF, 0xD8])];
  if (jfif) parts.push(JFIF);
  let keepScan = false;
  for (const seg of parsed.segments) {
    if (seg.marker === -1) { if (keepScan) parts.push(seg.raw); continue; }
    if (KEEP_MARKERS.has(seg.marker) || (seg.marker >= 0xD0 && seg.marker <= 0xD7)) {
      parts.push(seg.raw);
      keepScan = seg.marker === 0xDA;
    } else keepScan = false;
  }
  parts.push(new Uint8Array([0xFF, 0xD9]));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Check a cleaned file. Returns {ok, checks:[{ok, text}], blocks}.
export function verify(bytes) {
  const r = inspect(bytes);
  const checks = [];
  const has = (kind) => r.blocks.some((b) => b.kind === kind);
  checks.push({ ok: r.valid, text: r.valid ? 'File structure is a valid JPEG (SOI … EOI)' : 'File structure problem: ' + r.error });
  checks.push({ ok: !has('exif'), text: 'No EXIF (camera, serial, dates, GPS, MakerNotes)' });
  checks.push({ ok: !has('xmp'), text: 'No XMP (editing history, location, software)' });
  checks.push({ ok: !has('iptc'), text: 'No IPTC / Photoshop block (captions, author, keywords)' });
  checks.push({ ok: !has('icc'), text: 'No ICC colour profile' });
  checks.push({ ok: !has('mpf') && !has('thumbnail'), text: 'No embedded thumbnails or extra images' });
  checks.push({ ok: !has('c2pa'), text: 'No C2PA / content-credential manifest' });
  checks.push({ ok: !has('comment'), text: 'No comments' });
  checks.push({ ok: !has('adobe') && !has('other'), text: 'No other application blocks' });
  checks.push({ ok: r.trailing === 0, text: 'Nothing appended after the end of the image' });
  const allowed = r.blocks.filter((b) => b.kind === 'jfif').length;
  checks.push({ ok: true, text: allowed ? 'Only remaining header: JFIF (version + pixel aspect, nothing identifying)' : 'No headers at all, only image data' });
  return { ok: checks.every((c) => c.ok), checks, report: r };
}
