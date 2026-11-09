// Generates WorkMate's icons as PNG buffers without image files or dependencies:
// a rounded square with a check-mark "W" motif. `template` makes a monochrome tray icon.
const zlib = require("node:zlib");

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// Distance from point p to segment ab.
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function makeIcon(size, { template = false } = {}) {
  const px = Buffer.alloc(size * size * 4);
  const r = size * 0.22; // corner radius
  const stroke = size * (template ? 0.11 : 0.085);
  // "W" as four strokes, drawn inside the square.
  const pts = [[0.2, 0.3], [0.36, 0.72], [0.5, 0.42], [0.64, 0.72], [0.8, 0.3]].map(([x, y]) => [x * size, y * size]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = x + 0.5, cy = y + 0.5;
      const qx = Math.max(r - cx, 0, cx - (size - r)), qy = Math.max(r - cy, 0, cy - (size - r));
      const inside = Math.hypot(qx, qy) <= r;
      let d = Infinity;
      for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, segDist(cx, cy, ...pts[i], ...pts[i + 1]));
      const onW = d <= stroke / 2;
      const o = (y * size + x) * 4;
      if (template) {
        if (onW) { px[o] = px[o + 1] = px[o + 2] = 0; px[o + 3] = 255; }
      } else if (inside) {
        // Blue gradient background, white W.
        const g = cy / size;
        if (onW) { px[o] = px[o + 1] = px[o + 2] = 255; } else { px[o] = Math.round(47 + 30 * g); px[o + 1] = Math.round(111 - 20 * g); px[o + 2] = Math.round(222 - 30 * g); }
        px[o + 3] = 255;
      }
    }
  }
  return encodePng(size, px);
}

module.exports = { makeIcon };
