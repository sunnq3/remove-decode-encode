// Pixel-level operations. Canvas ops for geometry, ImageData loops for the rest.

// Fast PRNG seeded from the OS's cryptographic randomness.
export function makeRandom() {
  const s = new Uint32Array(4);
  crypto.getRandomValues(s);
  if (!(s[0] | s[1] | s[2] | s[3])) s[0] = 1;
  let [a, b, c, d] = s;
  return function rnd() {
    const t = a ^ (a << 11);
    a = b; b = c; c = d;
    d = (d ^ (d >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    return d / 4294967296;
  };
}

export function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

export function fromBitmap(bitmap) {
  const c = newCanvas(bitmap.width, bitmap.height);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bitmap, 0, 0);
  return c;
}

// Trim a random 1..maxPx pixels from each side.
export function cropRandom(canvas, maxPx, rnd) {
  const pick = () => 1 + Math.floor(rnd() * Math.max(1, maxPx));
  let t = pick(), r = pick(), b = pick(), l = pick();
  const w = canvas.width - l - r;
  const h = canvas.height - t - b;
  if (w < 16 || h < 16) return { canvas, crop: null };
  const c = newCanvas(w, h);
  ctx2d(c).drawImage(canvas, l, t, w, h, 0, 0, w, h);
  return { canvas: c, crop: { t, r, b, l } };
}

// Rotate by `deg` and zoom just enough that no empty corners show.
export function rotateCover(canvas, deg) {
  const w = canvas.width, h = canvas.height;
  const th = Math.abs(deg) * Math.PI / 180;
  const s = Math.cos(th) + Math.sin(th) * Math.max(w / h, h / w);
  const c = newCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.translate(w / 2, h / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.scale(s, s);
  ctx.drawImage(canvas, -w / 2, -h / 2);
  return c;
}

export function flipHorizontal(canvas) {
  const c = newCanvas(canvas.width, canvas.height);
  const ctx = ctx2d(c);
  ctx.translate(c.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(canvas, 0, 0);
  return c;
}

// High-quality downscale: halve repeatedly, then one final step.
export function resize(canvas, scale) {
  const tw = Math.max(1, Math.round(canvas.width * scale));
  const th = Math.max(1, Math.round(canvas.height * scale));
  let cur = canvas;
  while (cur.width / 2 >= tw && cur.height / 2 >= th) {
    const c = newCanvas(Math.round(cur.width / 2), Math.round(cur.height / 2));
    ctx2d(c).drawImage(cur, 0, 0, c.width, c.height);
    cur = c;
  }
  if (cur.width !== tw || cur.height !== th) {
    const c = newCanvas(tw, th);
    ctx2d(c).drawImage(cur, 0, 0, tw, th);
    cur = c;
  }
  return cur;
}

export function getPixels(canvas) {
  return ctx2d(canvas).getImageData(0, 0, canvas.width, canvas.height);
}

export function putPixels(img) {
  const c = newCanvas(img.width, img.height);
  ctx2d(c).putImageData(img, 0, 0);
  return c;
}

// Separable Gaussian blur on RGB, sigma in pixels.
export function gaussianBlur(img, sigma) {
  const { width: w, height: h, data } = img;
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h * 3);
  // horizontal
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let r0 = 0, g0 = 0, b0 = 0;
      for (let i = -r; i <= r; i++) {
        let xx = x + i;
        if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
        const p = (row + xx) * 4, kv = k[i + r];
        r0 += data[p] * kv; g0 += data[p + 1] * kv; b0 += data[p + 2] * kv;
      }
      const q = (row + x) * 3;
      tmp[q] = r0; tmp[q + 1] = g0; tmp[q + 2] = b0;
    }
  }
  // vertical
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let r0 = 0, g0 = 0, b0 = 0;
      for (let i = -r; i <= r; i++) {
        let yy = y + i;
        if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
        const q = (yy * w + x) * 3, kv = k[i + r];
        r0 += tmp[q] * kv; g0 += tmp[q + 1] * kv; b0 += tmp[q + 2] * kv;
      }
      const p = (y * w + x) * 4;
      data[p] = r0; data[p + 1] = g0; data[p + 2] = b0;
    }
  }
  return img;
}

// Add fresh Gaussian grain to brightness (same offset on R, G, B), sigma in 8-bit levels.
export function addNoise(img, sigma, rnd) {
  const TABLE = 1 << 16;
  const table = new Float32Array(TABLE);
  for (let i = 0; i < TABLE; i += 2) {
    const u1 = Math.max(rnd(), 1e-12), u2 = rnd();
    const m = Math.sqrt(-2 * Math.log(u1)) * sigma;
    table[i] = m * Math.cos(2 * Math.PI * u2);
    table[i + 1] = m * Math.sin(2 * Math.PI * u2);
  }
  const d = img.data;
  const seed = new Uint32Array(1);
  crypto.getRandomValues(seed);
  let x = seed[0] || 1;
  for (let p = 0; p < d.length; p += 4) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    const n = table[(x >>> 0) & (TABLE - 1)];
    d[p] += n; d[p + 1] += n; d[p + 2] += n; // Uint8ClampedArray rounds and clamps
  }
  return img;
}

export function grayscale(img) {
  const d = img.data;
  for (let p = 0; p < d.length; p += 4) {
    const y = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    d[p] = d[p + 1] = d[p + 2] = y;
  }
  return img;
}

// Random brightness and contrast change of 1-3% each, applied through a lookup table.
export function jitter(img, rnd) {
  const sign = () => (rnd() < 0.5 ? -1 : 1);
  const bright = sign() * (0.01 + rnd() * 0.02);
  const contrast = sign() * (0.01 + rnd() * 0.02);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = (v - 128) * (1 + contrast) + 128 + 255 * bright;
  const d = img.data;
  for (let p = 0; p < d.length; p += 4) { d[p] = lut[d[p]]; d[p + 1] = lut[d[p + 1]]; d[p + 2] = lut[d[p + 2]]; }
  return { img, bright, contrast };
}
