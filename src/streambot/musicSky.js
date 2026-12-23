'use strict';

const path = require('node:path');
const sharp = require('sharp');

const SIZE = 192;
const FRAMES = 48;
const COLS = 8;

// Paint soft points directly into small RGBA textures. Rendering thousands of
// transparent SVG paths on a single atlas caused multi-second startup delays.
function texture(width, height) {
  const pixels = Buffer.alloc(width * height * 4);
  function point(x, y, radius, color, intensity) {
    const r2 = radius * radius;
    for (let j = Math.max(0, Math.ceil(y - radius)); j <= Math.min(height - 1, y + radius); j++) {
      for (let i = Math.max(0, Math.ceil(x - radius)); i <= Math.min(width - 1, x + radius); i++) {
        const falloff = 1 - ((i - x) ** 2 + (j - y) ** 2) / r2;
        if (falloff <= 0) continue;
        const p = (j * width + i) * 4;
        const alpha = Math.round(255 * intensity * falloff * falloff);
        if (pixels[p + 3] >= alpha) continue;
        pixels[p] = color >> 16;
        pixels[p + 1] = (color >> 8) & 255;
        pixels[p + 2] = color & 255;
        pixels[p + 3] = alpha;
      }
    }
  }
  async function write(file) {
    await sharp(pixels, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 1 }).toFile(file);
    return file;
  }
  return { point, write };
}

// FFmpeg loops one decoded frame of each texture, moving the star field
// and selecting a small burst tile by presentation time.
async function createMusicSky(directory, palette) {
  const colors = palette.map(hex => parseInt(hex, 16));
  let seed = colors[0];
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const field = texture(960, 540);
  for (let i = 0; i < 450; i++) {
    const x = Math.floor(rand() * 960), y = Math.floor(rand() * 540);
    const r = 0.4 + rand() ** 3 * 1.35;
    const alpha = 0.38 + rand() * 0.62;
    field.point(x, y, r * 5, colors[0], alpha * 0.5);
    field.point(x, y, r * 1.4, i % 3 ? 0xffffff : colors[1], alpha);
    if (i % 16 === 0) {
      for (let d = -5; d <= 5; d++) {
        field.point(x + d, y, 1.2, 0xffffff, 1 - Math.abs(d) / 6);
        field.point(x, y + d, 1.2, 0xffffff, 1 - Math.abs(d) / 6);
      }
    }
  }
  const stars = await field.write(path.join(directory, 'stars.png'));
  const atlas = texture(SIZE * COLS, SIZE * FRAMES / COLS);
  for (let ray = 0; ray < 44; ray++) {
    const angle = (ray + rand() * 0.7) * 2 * Math.PI / 44;
    const distance = 38 + rand() * 47;
    const dx = Math.cos(angle) * distance, dy = Math.sin(angle) * distance;
    const size = 1.6 + rand() * 1.4;
    for (let i = 1; i < FRAMES - 1; i++) {
      const t = i / (FRAMES - 1);
      const radius = 1 - (1 - t) ** 3;
      const alpha = Math.min(1, t * 12) * (1 - t ** 1.4);
      const cx = (i % COLS + 0.5) * SIZE, cy = (Math.floor(i / COLS) + 0.5) * SIZE - 8;
      if (!ray) atlas.point(cx, cy, 84 * radius, colors[0], alpha * 0.43);
      const x = cx + dx * radius, y = cy + dy * radius + 14 * t * t;
      const tail = Math.min(radius, 0.26 * (1 - t));
      for (let j = 0; j < 20; j++) {
        const p = j / 20;
        atlas.point(x - dx * tail * p, y - (dy * tail + 3) * p, size, colors[ray % 2], alpha * (1 - p));
      }
      atlas.point(x, y, size * 1.2, 0xffffff, alpha);
    }
  }
  return { stars, bursts: await atlas.write(path.join(directory, 'sparks.png')) };
}

function skyFilter({ stars, bursts }, width, height, fps) {
  const loop = file => `movie=${file}:dec_threads=1,format=yuva420p,loop=loop=-1:size=1:start=0,settb=AVTB,setpts=N/(${fps}*TB)`;
  // A two-second burst every five seconds. The last tile is transparent.
  const frame = `min(${FRAMES - 1},floor(mod(t,5)*24))`;
  const size = 2 * Math.round(height * 0.15);
  return `${loop(stars)},scroll=h=${0.009 / fps}:v=${0.037 / fps},scale=${width}:${height}:flags=bilinear[stars];` +
    `[canvas][stars]overlay=shortest=1[sky];` +
    `${loop(bursts)},crop=${SIZE}:${SIZE}:x='mod(${frame},${COLS})*${SIZE}':y='floor((${frame})/${COLS})*${SIZE}',scale=${size}:${size}:flags=bilinear[sparks];` +
    `[sky][sparks]overlay=x='W*(0.08+0.36*mod(floor(t/5)*0.618+0.8,1))-w/2':y='H*(0.72+0.1*mod(floor(t/5),2))-h/2':shortest=1[backdrop];`;
}
module.exports = { createMusicSky, skyFilter };
