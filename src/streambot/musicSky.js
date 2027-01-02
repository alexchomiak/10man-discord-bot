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
async function createMusicSky(directory, palette, effects) {
  const colors = palette.map(hex => parseInt(hex, 16));
  let seed = colors[0];
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const width = effects && effects !== 'ultra' ? 640 : 960;
  const height = width * 9 / 16;
  const field = texture(width, height);
  for (let i = 0; i < (effects ? width / 2 : 450); i++) {
    const x = Math.floor(rand() * width), y = Math.floor(rand() * height);
    const r = 0.4 + rand() ** 3 * width / 720;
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
  if (effects === 'performance') return { stars };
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

function loopTexture(file, fps) {
  return `movie=${file}:dec_threads=1,format=yuva420p,loop=loop=-1:size=1:start=0,settb=AVTB,setpts=N/(${fps}*TB)`;
}

// Play the original 48 frames once per five-second window. Jitter the
// start within the quiet interval. The first and last tiles are blank.
function fireworks(bursts, height, fps) {
  const slot = 'floor(t/5)';
  const delay = `0.25+1.5*mod(abs(sin((${slot}+1)*78.233)*43758.5453),1)`;
  const frame = `clip(floor((mod(t,5)-(${delay}))*24),0,${FRAMES - 1})`;
  const size = 2 * Math.round(height * 0.15);
  // A golden-ratio step keeps consecutive centers at least 13% of the
  // frame width apart, even when their heights happen to be similar.
  const x = `W*(0.08+0.36*mod(${slot}*0.618034+0.8,1))-w/2`;
  const y = `H*(0.68+0.19*mod(abs(sin((${slot}+1)*12.9898)*43758.5453),1))-h/2`;
  return `${loopTexture(bursts, fps)},crop=${SIZE}:${SIZE}:x='mod(${frame},${COLS})*${SIZE}':y='floor((${frame})/${COLS})*${SIZE}',scale=${size}:${size}:flags=bilinear[sparks];` +
    `[wide][sparks]overlay=x='${x}':y='${y}':shortest=1[backdrop];`;
}

function skyFilter({ stars, bursts }, width, height, fps) {
  return `${loopTexture(stars, fps)},scroll=h=${0.009 / fps}:v=${0.037 / fps},scale=${width}:${height}:flags=bilinear[stars];` +
    '[canvas][stars]overlay=shortest=1[wide];' + fireworks(bursts, height, fps);
}

// The audio scanline is expanded only at light-map resolution. The expensive
// distance and ribbon math never runs on a full 1080p frame.
function lightMapFilter(effects) {
  const w = effects === 'ultra' ? 224 : effects === 'performance' ? 96 : 144;
  const field = [
    'st(0,X*1920/W-496)', 'st(1,Y*1080/H-366)',
    'st(2,hypot(max(0,abs(ld(0))-378),max(0,abs(ld(1))-201))-24)',
    'st(3,p(3,0)/255)', 'st(4,p(4,0)/255)',
    'st(5,ld(1)-495-79*sin(X*9/W+T*0.66)-32*sin(X*17/W-T))',
    // Rim bloom, kick wave, drop echo, then a drifting midrange ribbon.
    'st(6,12+(34+p(0,0)*0.72)*exp(-abs(ld(2))/49)' +
    '+65*(1-ld(3))*exp(-((ld(2)-ld(3)*260)^2)/1800)' +
    '+82*(1-ld(4))*exp(-((ld(2)-ld(4)*490)^2)/4000)' +
    '+(20+p(1,0)*0.52+p(5,0)*0.07)*exp(-abs(ld(5))/68))',
    // geq wraps out-of-range 8-bit values before the blur. Roll highlights
    // smoothly toward 255 while preserving the rest of the light map.
    'if(lte(ld(6),207),ld(6),255-48*exp((207-ld(6))/48))'
  ].join(';');
  return `pad=${w}:${w * 9 / 16}:0:0,geq=lum='${field}':i=nearest`;
}

function reactiveSky({ stars, bursts }, { width, height, fps, palette, effects }) {
  const ultra = effects === 'ultra';
  const tint = [0, 2, 4].map(i => parseInt(palette[0].slice(i, i + 2), 16) / 255);
  const size = ultra ? '960:540' : '640:360';
  return '[energy]split[map][treble];' +
    `[map]${lightMapFilter(effects)},gblur=sigma=0.9,format=gbrp,` +
    `lutrgb=r='val*${tint[0]}':g='val*${tint[1]}':b='val*${tint[2]}',scale=${size}:flags=bilinear,format=yuv420p[light];` +
    `${loopTexture(stars, fps)},scroll=h=${0.009 / fps}:v=${0.037 / fps},split[stars][matte];` +
    "[matte]alphaextract[points];[treble]crop=1:1:2:0,lut=y='min(255,112+val*2)'," +
    `scale=${size}:flags=neighbor[flash];[flash][points]blend=all_mode=multiply:shortest=1[twinkle];` +
    '[stars][twinkle]alphamerge=shortest=1[glints];[light][glints]overlay=shortest=1[galaxy];' +
    `[canvas]scale=${size}:flags=neighbor[small];` +
    `[small][galaxy]overlay=eof_action=pass,scale=${width}:${height}:flags=bilinear[${bursts ? 'wide' : 'backdrop'}];` +
    (bursts ? fireworks(bursts, height, fps) : '');
}

module.exports = { createMusicSky, skyFilter, reactiveSky, lightMapFilter };
