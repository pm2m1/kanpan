// Draws Kanpan's app icons (PNG) with no dependencies: a tea-stall lamp
// (amber disc) on the night sky with vibration arcs either side.
// Run: node scripts/make-icons.mjs   → web/icons/*.png
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'icons');
mkdirSync(out, { recursive: true });

const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      // 4×4 supersampling for smooth edges
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) { const p = pixel((x + (sx + 0.5) / 4) / size, (y + (sy + 0.5) / 4) / size); r += p[0]; g += p[1]; b += p[2]; }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r / 16; raw[o + 1] = g / 16; raw[o + 2] = b / 16; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const NIGHT = [0x12, 0x16, 0x33], CHAI = [0xf2, 0xa9, 0x3b], CREAM = [0xf7, 0xf0, 0xe4];
// scale < 1 keeps the motif inside the maskable safe zone (80 % circle).
const design = scale => (u, v) => {
  const x = (u - 0.5) / scale, y = (v - 0.5) / scale;
  const d = Math.hypot(x, y);
  if (d < 0.17) return CHAI;
  for (const R of [0.27, 0.37]) {
    const onRing = Math.abs(d - R) < 0.028;
    const side = Math.abs(x) > Math.abs(y) * 1.1; // arcs left and right only
    if (onRing && side) return CREAM;
  }
  return NIGHT;
};
for (const [name, size, scale] of [['icon-192.png', 192, 1], ['icon-512.png', 512, 1], ['maskable-512.png', 512, 0.72], ['apple-touch-icon.png', 180, 0.9]]) {
  writeFileSync(join(out, name), png(size, design(scale)));
  console.log('wrote web/icons/' + name);
}
