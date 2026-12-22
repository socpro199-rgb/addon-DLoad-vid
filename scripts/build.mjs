import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'extension');
const DIST_DIR = path.join(ROOT, 'dist');
const VENDOR_FFMPEG = path.join(DIST_DIR, 'vendor', 'ffmpeg');
const ICONS_DIR = path.join(DIST_DIR, 'icons');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function generateDownloadIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.46;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.hypot(dx, dy);

      if (dist <= r) {
        // Rounded gradient background (#2563eb -> #0891b2)
        const t = y / size;
        let red = Math.round(37 + (8 - 37) * t);
        let green = Math.round(99 + (145 - 99) * t);
        let blue = Math.round(235 + (178 - 235) * t);

        // White downward arrow shape
        const nx = (x + 0.5) / size;
        const ny = (y + 0.5) / size;
        const inShaft = Math.abs(nx - 0.5) <= 0.10 && ny >= 0.22 && ny <= 0.58;
        const inHead = ny >= 0.46 && ny <= 0.72 && Math.abs(nx - 0.5) <= (0.72 - ny) * 1.15;
        const inBar = ny >= 0.74 && ny <= 0.81 && Math.abs(nx - 0.5) <= 0.27;

        if (inShaft || inHead || inBar) {
          red = 255;
          green = 255;
          blue = 255;
        }

        raw[px] = red;
        raw[px + 1] = green;
        raw[px + 2] = blue;
        raw[px + 3] = 255;
      } else {
        raw[px + 3] = 0;
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function collectJsFiles(dir, ignorePrefix) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (ignorePrefix && full.startsWith(ignorePrefix)) continue;
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full, ignorePrefix));
    } else if (entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

// 1. Clean & copy extension source
fs.rmSync(DIST_DIR, { recursive: true, force: true });
copyDir(SRC_DIR, DIST_DIR);

// 2. Vendor @ffmpeg/ffmpeg & @ffmpeg/core UMD assets for offline MV3 usage
fs.mkdirSync(VENDOR_FFMPEG, { recursive: true });
const ffmpegUmdDir = path.join(ROOT, 'node_modules', '@ffmpeg', 'ffmpeg', 'dist', 'umd');
const coreUmdDir = path.join(ROOT, 'node_modules', '@ffmpeg', 'core', 'dist', 'umd');

if (!fs.existsSync(ffmpegUmdDir) || !fs.existsSync(coreUmdDir)) {
  throw new Error('Missing @ffmpeg/ffmpeg or @ffmpeg/core UMD folders. Run npm install first.');
}

for (const dir of [ffmpegUmdDir, coreUmdDir]) {
  for (const file of fs.readdirSync(dir)) {
    fs.copyFileSync(path.join(dir, file), path.join(VENDOR_FFMPEG, file));
  }
}

for (const required of ['ffmpeg.js', '814.ffmpeg.js', 'ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  const full = path.join(VENDOR_FFMPEG, required);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required vendored FFmpeg file: ${required}`);
  }
}

// 3. Generate PNG icons
fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(ICONS_DIR, `icon${size}.png`), generateDownloadIconPng(size));
}

// 4. Validate manifest.json and referenced files
const manifestPath = path.join(DIST_DIR, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.manifest_version !== 3) {
  throw new Error('manifest_version must be 3');
}
for (const iconPath of Object.values(manifest.icons || {})) {
  if (!fs.existsSync(path.join(DIST_DIR, iconPath))) {
    throw new Error(`Icon referenced in manifest missing: ${iconPath}`);
  }
}
for (const rel of [manifest.background?.service_worker, manifest.action?.default_popup]) {
  if (rel && !fs.existsSync(path.join(DIST_DIR, rel))) {
    throw new Error(`Manifest entry missing: ${rel}`);
  }
}

// 5. Syntax check all extension JS files
const jsFiles = collectJsFiles(DIST_DIR, VENDOR_FFMPEG);
for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

console.log(`Build complete! Validated ${jsFiles.length} JS files and packaged FFmpeg core into dist/.`);