import { build } from "esbuild";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const extDistDir = resolve(rootDir, "extension", "dist");
const extIconsDir = resolve(rootDir, "extension", "icons");

mkdirSync(extDistDir, { recursive: true });
mkdirSync(extIconsDir, { recursive: true });

// Deterministic pure-Node PNG icon generator (electric blue + dark slate fan-out motif)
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

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateExtensionIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rMax = size * 0.46;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));

      if (dist > size * 0.48) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Rounded dark-slate background with glowing cyan/indigo fan-out rays
      const radial = Math.hypot(dx, dy) / rMax;
      const angle = Math.atan2(dy, dx);
      const ray =
        radial < 0.78 &&
        radial > 0.16 &&
        (Math.abs(angle + 0.55) < 0.16 ||
          Math.abs(angle) < 0.16 ||
          Math.abs(angle - 0.55) < 0.16) &&
        dx > -size * 0.12;
      const hub = Math.hypot(dx + size * 0.14, dy) < size * 0.13;

      if (hub || ray) {
        raw[idx] = 56;
        raw[idx + 1] = 189;
        raw[idx + 2] = 248;
        raw[idx + 3] = 255;
      } else {
        raw[idx] = 15;
        raw[idx + 1] = 23;
        raw[idx + 2] = 42;
        raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const sz of [16, 48, 128]) {
  const iconPath = resolve(extIconsDir, `icon${sz}.png`);
  if (!existsSync(iconPath)) {
    writeFileSync(iconPath, generateExtensionIconPng(sz));
  }
}

await build({
  entryPoints: [
    resolve(rootDir, "extension/background.ts"),
    resolve(rootDir, "extension/offscreen.ts"),
    resolve(rootDir, "extension/app.ts"),
  ],
  outdir: extDistDir,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  sourcemap: true,
  // `linkedom` is only used as a dynamic fallback in Node.js when window.DOMParser is absent
  external: ["linkedom"],
});

console.log("Built unpacked Manifest V3 extension bundles into extension/dist/ and icons/");
