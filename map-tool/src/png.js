'use strict';

// Minimal dependency-free PNG writer (8-bit RGBA) used to synthesize the two
// historical map rasters offline. No image library is shipped to the browser.
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function setPx(buf, w, x, y, color) {
  if (x < 0 || y < 0 || x >= w) return;
  const i = (y * w + x) * 4;
  buf[i] = color[0];
  buf[i + 1] = color[1];
  buf[i + 2] = color[2];
  buf[i + 3] = color[3] ?? 255;
}

function stroke(buf, w, h, a, b, color, thick = 1) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
  const r = Math.floor(thick / 2);
  for (let s = 0; s <= steps; s++) {
    const x = Math.round(a[0] + (dx * s) / steps);
    const y = Math.round(a[1] + (dy * s) / steps);
    for (let ox = -r; ox <= r; ox++) {
      for (let oy = -r; oy <= r; oy++) setPx(buf, w, x + ox, y + oy, color);
    }
  }
}

function cross(buf, w, h, x, y, color) {
  for (let d = -7; d <= 7; d++) {
    setPx(buf, w, Math.round(x) + d, Math.round(y), color);
    setPx(buf, w, Math.round(x), Math.round(y) + d, color);
  }
}

function renderPng(width, height, basePixel, level, eraId, levelName) {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = basePixel(x, y);
      setPx(buf, width, x, y, c);
    }
  }

  const ink = eraId === 'old' ? [74, 58, 42, 255] : [40, 52, 78, 255];
  const faint = eraId === 'old' ? [120, 96, 70, 255] : [92, 104, 132, 255];
  for (const line of level.lines) stroke(buf, width, height, line.from, line.to, ink, levelName === 'hi' ? 2 : 1);
  for (const p of level.parcels) {
    const poly = p.imagePolygon;
    for (let k = 0; k < poly.length; k++) stroke(buf, width, height, poly[k], poly[(k + 1) % poly.length], faint);
  }
  for (const lm of level.landmarks) cross(buf, width, height, lm.image[0], lm.image[1], [176, 44, 32, 255]);

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter type 0
    buf.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

module.exports = { renderPng };
