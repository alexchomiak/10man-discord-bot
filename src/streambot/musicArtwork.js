'use strict';

const fs = require('node:fs/promises');
const { streamBrandTitle } = require('../streamBrand');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const QRCode = require('qrcode');
const { createMusicSky } = require('./musicSky');
const sharp = require('sharp');
const { workerDashboardUrl, fetchArtworkImage, circularAvatar } = require('./fillerArtwork');

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
}
function fitSize(label, width, max, bold = false) {
  const units = Array.from(label).reduce((n, c) =>
    n + (/[MW@%]|[^\x00-\x7F]/.test(c) ? 1.1 : /[A-Z]/.test(c) ? 0.8 : 0.62), 0);
  return Math.min(max, Math.floor(width / (units * (bold ? 1.08 : 1))));
}

function shorten(value, limit) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}
async function translucentImage(image, width, height, opacity = 0.88) {
  if (!image) return null;
  const mask = Buffer.from(`<svg width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff" fill-opacity="${opacity}"/></svg>`);
  return sharp(image).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
}
// Sample the decoded thumbnail once. Boost subdued artwork to readable accents
// without running any color analysis in the audio or video frame loop.
async function musicPalette(image) {
  if (!image) return ['acffba', '70bfff'];
  const pixels = await sharp(image).resize(12, 8, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  let best = 0, hue = 144;
  for (let i = 0; i < pixels.length; i += 3) {
    const [r, g, b] = pixels.subarray(i, i + 3);
    const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
    if (delta < 20 || delta <= best) continue;
    best = delta;
    hue = 60 * (max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta);
  }
  function color(h, low) {
    return [0, 4, 2].map(offset => {
      const k = (h / 60 + offset + 6) % 6;
      return Math.round(255 - (255 - low) * Math.max(0, Math.min(1, 5 - k, k - 1))).toString(16).padStart(2, '0');
    }).join('');
  }
  return [color(hue, 135), color(hue + (hue > -30 && hue < 75 ? -46 : 68), 110)];
}

function titleMarkup(title, y = 692) {
  const lines = [''];
  for (const word of shorten(title || 'Ready for music', 70).split(' ')) {
    const line = lines.at(-1);
    if (line && line.length + word.length >= 31 && lines.length === 1) lines.push(word);
    else lines[lines.length - 1] = line ? line + ' ' + word : word;
  }
  return lines.map((line, i) => {
    const label = shorten(line, 33);
    const size = fitSize(label, 788, 51, true);
    return `<text x="96" y="${y + i * 51}" font-size="${size}" font-weight="700" fill="#fff">${escapeXml(label)}</text>`;
  }).join('');
}

function musicSvg(url, workerId, title, hasThumbnail, chaptered, visualizer, palette) {
  const [a, b] = palette.map(color => '#' + color);
  const brand = shorten(streamBrandTitle(), 21);
  const displayUrl = shorten(url.replace(/^https?:\/\//, ''), 42);
  const worker = escapeXml(shorten(workerId.toUpperCase(), 12));
  const logo = [14, 30, 48, 24, 38, 18].map((h, i) =>
    `<rect x="${96 + i * 10}" y="${80 - h / 2}" width="6" height="${h}" rx="3" fill="${a}"/>`).join('');
  const vinyl = Array.from({ length: 36 }, (_, i) =>
    `<circle cx="496" cy="366" r="${80 + i * 3.5}" stroke="${a}" opacity="0.16" fill="none"/>`).join('');
  const ticks = Array.from({ length: 65 }, (_, i) =>
    `<path d="M${96 + i * 12.5} 945v${i % 8 ? 3 : 9}" stroke="${a}" opacity=".35" stroke-width="2"/>`).join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080">
    <style>text{font-family:DejaVu Sans,Arial,sans-serif;fill:#f7f8ff}.dim{fill:#b5bfd0}.ink{fill:${a}}</style>
    <defs>
      <radialGradient id="halo"><stop stop-color="${a}" stop-opacity=".32"/><stop offset="1" stop-color="${a}" stop-opacity="0"/></radialGradient>
      <radialGradient id="wash"><stop stop-color="${b}" stop-opacity=".23"/><stop offset="1" stop-color="${b}" stop-opacity="0"/></radialGradient>
      <clipPath id="panel"><rect x="960" y="42" width="906" height="996" rx="34"/></clipPath>
      <radialGradient id="quiet"><stop offset=".68" stop-color="#0c1020"/><stop offset="1" stop-color="#0c1020" stop-opacity="0"/></radialGradient>
      <linearGradient id="rim"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>
    </defs>
    <rect width="1920" height="1080" fill="#080a14" fill-opacity="${visualizer ? 0.46 : 1}"/>
    <ellipse cx="255" cy="133" rx="970" ry="720" fill="url(#halo)"/>
    <ellipse cx="720" cy="1000" rx="820" ry="490" fill="url(#wash)"/>
    <ellipse cx="1830" cy="600" rx="850" ry="980" fill="url(#halo)" opacity=".45"/>
    <rect x="958" y="40" width="910" height="1000" rx="36" fill="#0c1020" fill-opacity=".78" stroke="#ffffff" stroke-opacity=".12" stroke-width="2"/>
    <circle cx="1706" cy="153" r="207" fill="url(#quiet)" clip-path="url(#panel)"/>
    ${logo}
    <text x="175" y="92" font-size="${fitSize(brand, 388, 35, true)}" font-weight="700">${escapeXml(brand)}</text>
    <text x="896" y="88" text-anchor="end" class="ink" font-weight="700" font-size="20" letter-spacing="3">MUSIC  /  ${worker}</text>
    <rect x="94" y="139" width="804" height="454" rx="26" fill="#0c0e18" stroke="url(#rim)" stroke-opacity=".45" stroke-width="2"/>
    ${hasThumbnail ? '' : `<ellipse cx="496" cy="366" rx="399" ry="221" fill="url(#wash)"/><circle cx="496" cy="366" r="208" fill="#090a12"/>${vinyl}<circle cx="496" cy="366" r="75" fill="url(#rim)"/><circle cx="496" cy="366" r="12" fill="#0a0c14"/>`}
    <circle cx="104" cy="626" r="7" fill="${a}"/>
    <text x="127" y="633" font-size="19" font-weight="700" letter-spacing="4" class="ink">${title ? 'NOW PLAYING' : 'STANDBY'}</text>
    ${chaptered ? '' : titleMarkup(title)}
    ${visualizer ? ticks : ''}
    <path d="M96 939H896" stroke="url(#rim)" stroke-width="2" opacity=".55"/>
    <text x="1004" y="104" class="ink" font-size="19" letter-spacing="4" font-weight="700">WEB CONTROLLER</text>
    <text x="1000" y="155" font-size="38" font-weight="700">Scan to add music</text>
    <text x="1003" y="192" class="dim" font-size="${fitSize(displayUrl, 560, 22)}">${escapeXml(displayUrl)}</text>
    <text x="1000" y="244" font-size="21" font-weight="700" letter-spacing="4" class="ink">UP NEXT</text>

  </svg>`);
}
function queueSvg(items, { chaptered = false, currentTitle = null, palette } = {}) {
  const all = (items || []).filter(item => !item.isFiller);
  const songs = all.slice(0, 10);
  const x = chaptered ? 1000 : 0;
  const width = chaptered ? 1920 : 820;
  const accent = '#' + palette[0];
  const cards = songs.map((item, index) => {
    const y = index * 70;
    const duration = Math.round(item.totalDurationSec || item.durationSec || 0);
    const stamp = duration ? Math.floor(duration / 60) + ':' + String(duration % 60).padStart(2, '0') : '';
    const label = shorten(item.title || 'Untitled', stamp ? 38 : 42);
    const size = fitSize(label, stamp ? 550 : 654, 24);
    return `<rect x="${x}" y="${y}" width="818" height="64" rx="12" fill="${index ? '#1b2131' : accent}" fill-opacity="${index ? 0.65 : 0.14}"/>
      <text x="${x + 10}" y="${y + 40}" font-size="18" fill="${index ? '#adb5c8' : accent}">${String(index + 1).padStart(2, '0')}</text>
      <rect x="${x + 45}" y="${y + 9}" width="80" height="45" rx="5" fill="#0b141c" fill-opacity=".2"/>
      ${item.thumbnail ? '' : `<text x="${x + 75}" y="${y + 41}" font-size="26" fill="${accent}">♪</text>`}
      <text x="${x + 143}" y="${y + 40}" font-size="${size}" fill="#f0f3fa">${escapeXml(label)}</text>
      <text x="${x + 800}" y="${y + 40}" font-size="19" text-anchor="end" fill="#bcc4da">${stamp}</text>`;
  }).join('');
  const empty = `<circle cx="${x + 410}" cy="270" r="64" fill="${accent}" opacity=".08"/>
    <path d="M${x + 386} 270h48m-24 -24v48" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
    <text x="${x + 410}" y="399" text-anchor="middle" font-size="34" font-weight="700" fill="white">The queue is open</text>
    <text x="${x + 410}" y="449" text-anchor="middle" font-size="24" fill="#b5bfd0">Scan the code to pick the next track.</text>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="750" font-family="DejaVu Sans,Arial,sans-serif">
    ${chaptered ? titleMarkup(currentTitle, 427) : ''}${cards || empty}
    ${songs.length ? `<text x="${x + 8}" y="${songs.length * 70 + 31}" font-size="20" fill="${accent}">${all.length > 10 ? '+' + (all.length - 10) + ' more' : all.length + (all.length === 1 ? ' track' : ' tracks')} queued</text>` : ''}
  </svg>`);
}
// Queue PNGs use the same 1920x1080 design coordinates as the base artwork.
function musicQueueFilter({ width = 1920, height = 1080, chaptered = false } = {}) {
  const sx = width / 1920;
  const sy = height / 1080;
  return `[2:v]format=rgba,scale=${Math.round((chaptered ? 1920 : 820) * sx)}:${Math.round(750 * sy)}[queue];` +
    `[stage][queue]overlay=${chaptered ? 0 : Math.round(1000 * sx)}:${Math.round(265 * sy)}:repeatlast=1:shortest=0`;
}
function chapterIndex(artwork) {
  if (!artwork.chaptered) return -1;
  const position = artwork.getPosition?.() || 0;
  for (let i = artwork.chapters.length - 1; i >= 0; i--) {
    if (position >= artwork.chapters[i].startSec) return i;
  }
  return -1;
}
async function queueFrame(artwork, items, signal) {
  const chapter = chapterIndex(artwork);
  const chapterItems = artwork.chaptered ? artwork.chapters.slice(chapter + 1).map(item => ({
    title: item.title, thumbnail: artwork.thumbnail })) : [];
  const displayItems = [...chapterItems, ...(items || [])];
  const all = displayItems.filter(item => !item.isFiller);
  const songs = all.slice(0, 10);
  const images = await Promise.all(songs.map(async item => {
    if (!item.thumbnail) return null;
    if (!artwork.thumbnailCache.has(item.thumbnail)) {
      artwork.thumbnailCache.set(item.thumbnail,
        fetchArtworkImage(item.thumbnail, { width: 80, height: 45, fit: 'contain' }, signal)
          .then(image => translucentImage(image, 80, 45, 0.9)));
    }
    return artwork.thumbnailCache.get(item.thumbnail);
  }));
  signal?.throwIfAborted();
  const used = new Set(songs.map(item => item.thumbnail).filter(Boolean));
  for (const url of artwork.thumbnailCache.keys()) {
    if (!used.has(url)) artwork.thumbnailCache.delete(url);
  }
  const composites = images.flatMap((image, index) => image ? [{ input: image,
    left: (artwork.chaptered ? 1000 : 0) + 45, top: index * 70 + 9 }] : []);
  const currentTitle = chapter >= 0 ? artwork.chapters[chapter].title : artwork.title;
  const frame = await sharp(queueSvg(displayItems, { chaptered: artwork.chaptered, currentTitle, palette: artwork.palette }))
    .composite(composites).png().toBuffer();
  artwork.chapterIndex = chapter;
  return frame;
}
function startMusicQueueFrames(artwork) {
  if (artwork.timer) return;
  const push = () => {
    if (artwork.queueStream.destroyed || !artwork.queueFrame) return;
    // A slow FFmpeg reader must never cause an unbounded Node-side image queue.
    if (artwork.queueStream.writableLength < artwork.queueFrame.length) artwork.queueStream.write(artwork.queueFrame);
  };
  push();
  artwork.timer = setInterval(push, 100);
  artwork.timer.unref?.();
  if (artwork.chaptered) {
    artwork.chapterTimer = setInterval(() => {
      if (chapterIndex(artwork) !== artwork.chapterIndex) {
        void updateMusicQueue(artwork, artwork.queueItems, artwork.signal).catch(() => {});
      }
    }, 500);
    artwork.chapterTimer.unref?.();
  }
}
function stopMusicQueueFrames(artwork) {
  if (!artwork) return;
  clearInterval(artwork.timer);
  clearInterval(artwork.chapterTimer);
  artwork.timer = null;
  artwork.chapterTimer = null;
  artwork.queueStream?.destroy();
  artwork.thumbnailCache?.clear();
}
async function createMusicArtwork({ baseUrl, workerId, accessCode, randomCodes = false, title, thumbnail = null, avatarUrl = null,
  queue = [], chapters = null, getPosition = null, width = 1920, height = 1080, visualizer = false, effects, previous = null, signal }) {
  const url = workerDashboardUrl(baseUrl, randomCodes ? accessCode : workerId);
  if (!url) throw new Error('STREAM_DASHBOARD_BASE_URL must be an http(s) dashboard URL for Music Mode');
  signal?.throwIfAborted();
  const [currentThumbnail, avatarImage] = await Promise.all([
    thumbnail ? fetchArtworkImage(thumbnail, { width: 800, height: 450, fit: 'contain' }, signal) : null,
    avatarUrl ? fetchArtworkImage(avatarUrl, { width: 48, height: 48 }, signal) : null
  ]);
  signal?.throwIfAborted();
  const palette = await musicPalette(currentThumbnail);
  const qr = await QRCode.toBuffer(url, { type: 'png', width: 196, margin: 4,
    errorCorrectionLevel: 'H', color: { dark: '#' + palette[0], light: '#00000000' } });
  const composites = [{ input: qr, left: 1608, top: 55 }];
  if (currentThumbnail) {
    const mask = Buffer.from('<svg width="800" height="450"><rect width="800" height="450" rx="24" fill="white"/></svg>');
    composites.push({ input: await sharp(currentThumbnail).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer(), left: 96, top: 141 });
  }
  const avatar = await circularAvatar(avatarImage, 48);
  if (avatar) {
    const ring = Buffer.from(`<svg width="60" height="60"><circle cx="30" cy="30" r="28" fill="#0c1020" stroke="#${palette[0]}" stroke-width="3"/></svg>`);
    composites.push({ input: ring, left: 1676, top: 123 });
    composites.push({ input: avatar, left: 1682, top: 129 });
  }
  const chaptered = Array.isArray(chapters) && chapters.length > 1;
  // Sharp applies resize before composite, regardless of call order. Finish the
  // 1920x1080 design first so every layer shares the same coordinate system.
  const design = await sharp(musicSvg(url, workerId, title, !!currentThumbnail, chaptered, visualizer, palette))
    .composite(composites).png().toBuffer();
  const image = await sharp(design).resize(width, height).png().toBuffer();
  signal?.throwIfAborted();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sbot-music-'));
  try {
    const file = path.join(directory, 'frame.png');
    await fs.writeFile(file, image, { mode: 0o600 });
    const sky = visualizer ? await createMusicSky(directory, palette, effects) : null;
    const cover = visualizer && effects !== 'performance' && title
      ? await sharp(design).extract({ left: 96, top: 141, width: 800, height: 450 })
        .resize(256, 144).removeAlpha().raw().toBuffer() : null;
    const dissolve = cover && previous?.cover ? await coverTransition(directory, previous.cover, cover) : null;
    const artwork = { file, directory, url, visualizer, cover, dissolve, effects, palette, sky, queueStream: new PassThrough({ highWaterMark: 512 * 1024 }),
      title, thumbnail, chapters, chaptered, chapterIndex: -1, getPosition,
      queueItems: [...queue], signal, thumbnailCache: new Map(), queueFrame: null, timer: null };
    artwork.queueFrame = await queueFrame(artwork, queue, signal);
    return artwork;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
async function updateMusicQueue(artwork, queue, signal) {
  if (!artwork?.queueStream || artwork.queueStream.destroyed) return;
  artwork.queueItems = [...queue];
  if (artwork.rendering) { artwork.dirty = true; return; }
  artwork.rendering = true;
  try {
    do {
      artwork.dirty = false;
      const frame = await queueFrame(artwork, artwork.queueItems, signal);
      if (!artwork.queueStream.destroyed) artwork.queueFrame = frame;
    } while (artwork.dirty && !artwork.queueStream.destroyed);
  } finally { artwork.rendering = false; }
}
module.exports = { musicQueueFilter, createMusicArtwork, updateMusicQueue, startMusicQueueFrames,
  stopMusicQueueFrames };

// A finite strip of small RGBA frames. Only the previous RGB thumbnail survives
// between producers. The outgoing fragments pick up the incoming art's colors.
async function coverTransition(directory, before, after) {
  const width = 256, height = 144;
  const pixels = Buffer.alloc(width * height * 16 * 4);
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const seed = (Math.sin(x * 7.31 + y * 19.71) * 43758.5453) % 1 * 0.5 + 0.5;
      for (let frame = 0; frame < 16; frame++) {
        const t = Math.max(0, (frame - 4 * seed - x / 52) / 7);
        if (t >= 1) continue;
        const dx = Math.round(t * (8 + 26 * seed));
        const dy = Math.round(t * (18 * Math.cos(x + y + seed * 12) - 32 * t));
        for (let j = 0; j < 4 - t * 4; j++) {
          for (let i = 0; i < 4 - t * 4; i++) {
            const u = x + dx + i, v = y + dy + j;
            if (u >= width || v < 0 || v >= height || Math.hypot(Math.max(0, Math.abs(u - 128) - 120), Math.max(0, Math.abs(v - 72) - 64)) > 8) continue;
            const src = ((y + j) * width + x + i) * 3;
            const dest = ((frame * height + v) * width + u) * 4;
            for (let k = 0; k < 3; k++) pixels[dest + k] = Math.min(255,
              before[src + k] * (1 - t) + after[src + k] * t + 95 * Math.sin(t * Math.PI));
            pixels[dest + 3] = 255 * (1 - t);
          }
        }
      }
    }
  }
  const file = path.join(directory, 'dissolve.png');
  await sharp(pixels, { raw: { width, height: height * 16, channels: 4 } }).png({ compressionLevel: 1 }).toFile(file);
  return file;
}
