# Photo Scrubber

Strips everything from a photo (EXIF, GPS, XMP, IPTC, ICC, MakerNotes, thumbnails, depth maps, motion-photo video, C2PA, comments, appended data) by throwing the file away and rebuilding it from raw pixels. Optional pixel changes degrade the camera's sensor fingerprint.

**Use it:** https://sunnq3.github.io/remove-decode-encode/

Runs entirely in the browser tab. The page's Content-Security-Policy blocks all network access except loading its own files.

## How to use

1. **Choose photos** (or drop / paste them). Every field in each file is listed immediately, read with ExifTool running locally; identifying fields are shown in red.
2. **Pick options** or a preset (Metadata only / Balanced / Maximum).
3. **Clean & download.** Each photo downloads as `NNNNN_cleaned.jpg` (5 random digits), and the cleaned file is read back with ExifTool so you can see everything left in it.

## What always happens

- The image is decoded to raw pixels on a blank canvas (rotation baked in, colours converted to sRGB). Nothing from the original file is carried over.
- A fresh JPEG is encoded, then rebuilt segment by segment keeping only `DQT`, `DHT`, `SOF`, `DRI`, `SOS` and scan data. By default there is no header at all.

## Options

Green = helps against camera fingerprinting, amber = slight, grey = no effect.

| Option | Effect | What it does |
|---|---|---|
| Downscale | green | Averages away sensor noise, hides native resolution |
| Random edge crop | green | Misaligns the sensor pattern and original 8×8 blocks |
| Micro-tilt | green | Sub-pixel resampling scrambles pixel noise |
| Soften | green | Removes the fine noise fingerprints live in |
| Add grain | green | Buries leftover sensor noise |
| Encoder smoothing | green | mozjpeg noise smoothing during compression |
| Tone jitter | amber | Breaks exact pixel matches |
| Black and white | amber | Drops colour information |
| Mirror | amber | Easily undone by forensic tools |
| Quality, extra recompressions | amber | Lower quality / more passes erase more detail |
| Colour resolution, compression tables, progressive, JFIF header, encoder | grey | Size, look and compression signature only |
| Check the result | — | Lists everything left in the cleaned file |

## Run locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```
