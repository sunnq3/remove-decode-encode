# remove-decode-encode · Photo Scrubber

A browser tool that strips **everything** from a photo (EXIF, GPS, XMP, IPTC, ICC, MakerNotes, thumbnails, depth maps, motion-photo video, C2PA, comments, appended data) by throwing the file away and rebuilding it from raw pixels. Optional pixel changes degrade the camera's sensor fingerprint.

**Use it:** https://sunnq3.github.io/remove-decode-encode/

Everything runs locally in the page. A Content-Security-Policy blocks all network access except loading the page's own files, so photos cannot be uploaded anywhere.

## What it always does

1. **Decode to raw pixels.** The image is drawn onto a blank canvas; only colour values survive. EXIF rotation is baked in and colours are converted to sRGB first so the result looks the same.
2. **Encode a fresh JPEG** (mozjpeg compiled to WebAssembly, or the browser's own encoder).
3. **Rebuild the file** segment by segment, keeping only `DQT`, `DHT`, `SOF`, `DRI`, `SOS` + scan data (and optionally a standard JFIF header). Nothing an encoder adds can slip through.
4. **Download** as `NNNNN_cleaned.jpg` (5 random digits).

## Options

| Option | Fingerprint effect | What it does |
|---|---|---|
| Downscale | helps | Averages pixels, washing out sensor noise and hiding native resolution |
| Random edge crop | helps | Trims 1–N random px per side; misaligns sensor pattern and 8×8 blocks |
| Micro-rotation | helps | Small random rotation with cover zoom; resampling scrambles pixel noise |
| Denoise (blur) | helps | Removes the fine noise where sensor fingerprints live |
| Add fresh grain | helps | Buries leftover sensor noise under new random noise |
| mozjpeg smoothing | helps | Encoder-side noise smoothing |
| Brightness/contrast jitter | slight | Defeats exact pixel hashes; fingerprints mostly survive |
| Black and white | slight | Drops colour channels and colour-processing signature |
| Mirror | slight | Forensic tools test mirrored copies, so little effect alone |
| Quality | slight | Lower = more detail erased, more artefacts |
| Extra recompression passes | slight | Each round erodes a bit more detail |
| Encoder, subsampling, quant tables, progressive, JFIF | none | Change look, size and compression signature only |
| Show what was in the original | — | Lists camera, serials, GPS, dates, software, thumbnails, blocks found |
| Check the result | — | Re-reads the output and confirms no metadata blocks or trailing data remain, and that it decodes |

Presets: **Metadata only**, **Balanced** (default), **Maximum**.

## What no tool can strip

What the photo shows, invisible pixel watermarks (weakened but not guaranteed removed by the pixel options), and, with enough reference photos and light settings, possibly traces of the sensor fingerprint.

## Run locally

ES modules and WebAssembly need to be served over HTTP (not opened as `file://`):

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

## Credits

JPEG encoding: [mozjpeg](https://github.com/mozilla/mozjpeg) via [jSquash](https://github.com/jamsinclair/jSquash) (`vendor/jsquash-jpeg`, Apache-2.0; codec licenses in `vendor/jsquash-jpeg/codec/LICENSE.codec.md`).
