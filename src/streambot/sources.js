'use strict';

const { ytdlpPresence, jellyfinPresence, isTwitchUrl } = require('./presenceMetadata');

const { spawn } = require('child_process');
const { M } = require('./messages');
const { TAG } = require('./config');

const SHARETV_FETCH_TIMEOUT_MS = 10000;

function log(...parts) {
  console.log(TAG, ...parts);
}

function verboseLog(config, ...parts) {
  if (config?.verbose === true) log(...parts);
}

function isYoutubeHlsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'manifest.googlevideo.com' &&
      url.pathname.startsWith('/api/manifest/hls_playlist/');
  } catch { return false; }
}

function youtubePlaylistId(value) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname.toLowerCase())) return null;
    const id = url.searchParams.get('list');
    return id && /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
  } catch { return null; }
}

function stripTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function hostOf(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isYoutubeUrl(value) {
  const host = hostOf(value);
  return host != null && ['youtube.com', 'youtu.be', 'youtube-nocookie.com']
    .some(domain => host === domain || host.endsWith(`.${domain}`));
}

function thumbnailUrl(value, base) {
  if (!value) return null;
  try {
    const url = new URL(String(value), base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.toString();
  } catch { return null; }
}

function extractSlug(path) {
  const p = String(path || '').trim();
  if (!p) return null;
  const withSlash = p.startsWith('/') ? p : `/${p}`;
  const s = withSlash.match(/\/s\/([A-Za-z0-9_-]+)\/?$/);
  if (s) return s[1];
  const segs = withSlash.split('/').filter(Boolean);
  const last = segs[segs.length - 1];
  if (last && /^[A-Za-z0-9_-]+$/.test(last)) return last;
  return null;
}

function detectShareSlug(raw, cfg) {
  const base = stripTrailingSlash(cfg.shareTvBase);
  const allowHosts = Array.isArray(cfg.shareTvAllowHosts) ? cfg.shareTvAllowHosts : [];
  if (/^https?:\/\//i.test(raw)) {
    const host = hostOf(raw);
    if (host) {
      if (allowHosts.includes(host)) return extractSlug(raw);
      if (base && raw.startsWith(`${base}/`)) return extractSlug(raw.slice(base.length));
    }
    return null;
  }
  if (!base) return null;
  return extractSlug(raw);
}

async function fetchShareApi(baseUrl, slug) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHARETV_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api/public/share/${encodeURIComponent(slug)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal
    });
    if (res.status === 404) return { status: 404, body: null };
    if (!res.ok) return { status: res.status, body: null };
    const body = await res.json().catch(() => null);
    return { status: res.status, body: typeof body === 'object' && body !== null ? body : null };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

function shareProgramme(share) {
  const rows = Array.isArray(share.programs) ? share.programs : [];
  const now = Number(share.server_now) || Date.now() / 1000;
  const isCurrent = row => row && Number(row.start_at ?? row.starts_at) <= now &&
    now < Number(row.end_at ?? row.ends_at);
  const activeId = share.active_program_id ?? share.active_event_id;
  const active = activeId != null && rows.find(row => isCurrent(row) && String(row.id) === String(activeId));
  if (active) return active;
  return rows.find(isCurrent) || null;
}

// Read-only scheduler suggestion. This never resolves or starts playable media.
async function getShareTvScheduleHint(source, cfg = {}) {
  const raw = typeof source === 'string' ? source.trim() : '';
  const base = stripTrailingSlash(cfg.shareTvBase);
  const shaped = looksLikeShareTv(raw) || /^\/s\/[A-Za-z0-9_-]+\/?$/.test(raw);
  const slug = shaped ? detectShareSlug(raw, cfg) : null;
  if (!slug || !base) return { detected: false, startAt: null };
  const empty = { detected: true, startAt: null };
  const controller = new AbortController();
  let timer;
  try {
    const endpoint = new URL(`${base}/api/public/share/${encodeURIComponent(slug)}`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return empty;
    const request = (async () => {
      try {
        const response = await fetch(endpoint.toString(), {
          method: 'GET', headers: { accept: 'application/json' },
          redirect: 'error', signal: controller.signal
        });
        if (!response.ok) return empty;
        const { share } = await response.json();
        if (!share || share.locked === true || share.mode === 'channel') return empty;
        const now = Math.max(Date.now() / 1000, Number(share.server_now) || 0);
        if (Number(share.ends_at) > 0 && Number(share.ends_at) <= now) return empty;
        const rows = Array.isArray(share.programs) ? share.programs :
          (Array.isArray(share.events) ? share.events : []);
        const future = rows.filter(row => {
          const start = Number(row?.start_at ?? row?.starts_at);
          const end = Number(row?.end_at ?? row?.ends_at);
          return Number.isFinite(start) && start > now && end > start &&
            start * 1000 <= 8640000000000000 &&
            (!(Number(share.ends_at) > 0) || start < Number(share.ends_at));
        }).sort((a, b) => Number(a.start_at ?? a.starts_at) - Number(b.start_at ?? b.starts_at));
        if (!future.length) return empty;
        const programme = future[0];
        return { detected: true, startAt: new Date(Number(programme.start_at ?? programme.starts_at) * 1000).toISOString(),
          ...(typeof programme.title === 'string' && programme.title.trim() ? { title: programme.title } : {}) };
      } catch { return empty; }
    })();
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(empty); }, 1500);
    });
    return await Promise.race([request, timeout]);
  } catch { return empty; }
  finally { clearTimeout(timer); }
}

// Optional NEW integration endpoint: metadata failure must never fail playback.
// Credentials go only to the configured base, with redirects disabled.
async function fetchSharePreview(base, slug, cfg, signal) {
  const key = String(cfg.shareTvApiKey || '').trim();
  if (!key) return null;
  const controller = new AbortController();
  let timer;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  let abortListener;
  const cancelled = new Promise(resolve => {
    abortListener = () => resolve(null);
    controller.signal.addEventListener('abort', abortListener, { once: true });
    if (controller.signal.aborted) resolve(null);
  });
  try {
    if (controller.signal.aborted) return null;
    const endpoint = new URL(`${base}/api/integrations/discord/share/${encodeURIComponent(slug)}/preview`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return null;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, 1500);
    });
    const request = (async () => {
      try {
        const response = await fetch(endpoint.toString(), {
          headers: { accept: 'application/json', 'X-API-Key': key },
          redirect: 'error', signal: controller.signal
        });
        if (!response.ok) return null;
        const body = await response.json();
        return body?.preview && typeof body.preview === 'object' ? body.preview : null;
      } catch { return null; }
    })();
    return await Promise.race([request, timeout, cancelled]);
  } catch { return null; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    controller.signal.removeEventListener('abort', abortListener);
  }
}

// Uses the configured integration host and credentials only; no playback resolution.
async function getShareTvPreview(input, cfg, signal) {
  const base = stripTrailingSlash(cfg.shareTvBase);
  const slug = detectShareSlug(String(input || ''), cfg);
  if (!base || !slug) return null;
  return fetchSharePreview(base, slug, cfg, signal);
}

// Platform-page hosts (mirrors iptv-share's PLATFORM_PAGE_HOSTS). A URL on one
// of these is a page, not a media endpoint: it must go through yt-dlp.
const PLATFORM_PAGE_HOSTS = [
  'twitch.tv', 'youtube.com', 'youtu.be', 'youtube-nocookie.com',
  'vimeo.com', 'facebook.com', 'fb.watch',
  'instagram.com', 'tiktok.com', 'tmuxapp.com'
];

// True for anything that has the shape of an IPTV-Share /s/<slug> link or a
// bare slug. Such inputs are NEVER yt-dlp-page candidates: a share page is not
// playable media, so handing it to yt-dlp only produces a misleading
// "could not resolve that URL" error.
function looksLikeShareTv(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (/^[A-Za-z0-9_-]+$/.test(s)) return true;
  if (/^https?:\/\//i.test(s)) {
    let p;
    try { p = new URL(s).pathname; } catch { return false; }
    return /^\/s\/[A-Za-z0-9_-]+([/?#]|$)/.test(p);
  }
  return false;
}

function isPlatformPage(raw) {
  let host;
  try {
    host = new URL(String(raw)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return PLATFORM_PAGE_HOSTS.some((h) => host === h || host.endsWith('.' + h));
}

async function resolveShareTv(raw, cfg) {
  const base = stripTrailingSlash(cfg.shareTvBase);
  const slug = detectShareSlug(raw, cfg);
  if (!slug || !base) return null;

  verboseLog(cfg, `resolving ShareTV slug "${slug}" against ${base}`);
  const { status, body } = await fetchShareApi(base, slug);
  const share = body && body.share && typeof body.share === 'object' ? body.share : null;

  if (status === 404) return { kind: 'sharetv', available: false, note: M.SHARETV_NOT_FOUND };
  if (status === 0) return { kind: 'sharetv', available: false, note: M.SHARETV_BASE_UNREACHABLE };
  if (!share) return { kind: 'sharetv', available: false, note: M.SHARETV_OFFLINE };
  if (share.locked === true) return { kind: 'sharetv', available: false, note: M.SHARETV_LOCKED };

  // Priority: media_url > stream_url > hls_url.
  // For "platform" shares iptv-share publishes the ORIGINAL platform page URL
  // as media_url (e.g. https://twitch.tv/example) — NOT a proxied or resolved
  // URL. The bot owns yt-dlp resolution, so media_url flows through
  // resolveDirect (no match) and lands on resolveYtdlp below.
  // Ordinary shares: prefer stream_url (continuous MPEG-TS) over hls_url.
  // The library detects HLS by an "m3u" substring in the URL (newApi.js:85);
  // our hls_url endpoints (/api/public/stream/<slug>?...&hls=1) fail that
  // test, so non-HLS reconnect flags get applied to an HLS playlist and
  // ffmpeg reconnect-loops on every segment EOF — Demuxer.open never
  // resolves and the go-live handshake never happens. The raw stream_url
  // is a continuous live stream the reconnect flags are designed for and
  // demuxes cleanly (verified in-container).
  const rel = share.media_url || share.stream_url || share.hls_url;
  if (share.stream_available === false || !rel) {
    return { kind: 'sharetv', available: false, note: M.SHARETV_NO_EVENT };
  }

  let streamUrl;
  try {
    streamUrl = new URL(rel, base).toString();
  } catch {
    if (/^https?:\/\//i.test(String(rel))) streamUrl = String(rel);
    else return { kind: 'sharetv', available: false, note: M.SHARETV_NO_EVENT };
  }

  // iptv-share pins generated stream URLs to ITS OWN server host
  // (e.g. http://localhost:8080/...). That host is only meaningful where
  // iptv-share runs — from the bot (often in Docker) it is a dead loopback.
  // Rewrite to the host of SHARETV_BASE, preserving path + query.
  const baseHost = hostOf(base);
  let rawStream;
  try {
    rawStream = new URL(streamUrl);
  } catch {
    rawStream = null;
  }
  // Platform shares carry the ORIGINAL platform page URL (e.g. twitch.tv) as
  // their media — that is expected and resolves via yt-dlp below, so never
  // treat it as a cross-host stream URL.
  if (rawStream && baseHost && rawStream.hostname.toLowerCase() !== baseHost && !isPlatformPage(streamUrl)) {
    if (rawStream.hostname === 'localhost' || /^127\./.test(rawStream.hostname) || rawStream.hostname === '::1' || rawStream.hostname === '[::1]') {
      streamUrl = new URL(rawStream.pathname + rawStream.search, base).toString();
    } else {
      verboseLog(cfg, `ignoring cross-host stream URL ${rawStream.hostname} (base is ${baseHost})`);
      return { kind: 'sharetv', available: false, note: M.SHARETV_OFFLINE };
    }
  }

  const programme = shareProgramme(share);
  const publicImage = thumbnailUrl(programme?.icon_url, base);
  const preview = await fetchSharePreview(base, slug, cfg);
  const programmeDescription = typeof preview?.programme?.description === 'string' ? preview.programme.description : null;
  const contentTitle = preview?.programme?.title || programme?.title || null;
  const title = typeof share.title === 'string' ? share.title :
    (typeof preview?.programme?.title === 'string' ? preview.programme.title : programme?.title || null);
  const channel = typeof share.channel_name === 'string' ? share.channel_name :
    (typeof preview?.channel_name === 'string' ? preview.channel_name : null);
  const thumbnail = publicImage || thumbnailUrl(preview?.programme?.icon_url, base) ||
    thumbnailUrl(share.background_image_url, base) || thumbnailUrl(share.icon_url, base);

  // Platform share: media_url is the ORIGINAL platform page URL (e.g.
  // https://twitch.tv/example). Not playable by ffmpeg, and the bot owns
  // yt-dlp resolution, so resolve it here before returning. Ordinary
  // HLS/MPEG-TS/native shares have no media_url and never enter this branch.
  const isPlatform =
    share.media_kind === 'platform' ||
    (share.media_kind == null && isPlatformPage(streamUrl));
  if (isPlatform) {
    const ytdlp = await resolveYtdlp(streamUrl, cfg);
    if (ytdlp.available) {
      const out = {
        kind: 'sharetv',
        title,
        contentTitle: ytdlp.title || contentTitle || title,
        programmeDescription,
        thumbnail: ytdlp.thumbnail || thumbnail || null,
        channel,
        available: true,
        startOffsetSec: ytdlp.startOffsetSec || null,
        // A platform share resolves to yt-dlp output: a VOD (seekable) unless
        // the platform itself is live, which yt-dlp would mark as live.
        isLive: ytdlp.isLive === true,
        totalDurationSec: ytdlp.totalDurationSec != null ? ytdlp.totalDurationSec : null,
        chapters: ytdlp.chapters || null,
        note: ytdlp.note || 'platform share resolved via yt-dlp'
      };
      if (ytdlp.streamType === 'dash') {
        out.streamType = 'dash';
        out.videoUrl = ytdlp.videoUrl;
        out.audioUrl = ytdlp.audioUrl;
      } else {
        out.streamType = 'single';
        out.streamUrl = ytdlp.streamUrl;
      }
      return out;
    }
    return {
      kind: 'sharetv',
      available: false,
      note: (ytdlp && ytdlp.note) || M.YTDLP_RESOLVE_FAILED()
    };
  }

  // Ordinary (non-platform) shares are continuous LIVE feeds (MPEG-TS/HLS):
  // not seekable → $scrub is N/A, $catchup (jump to live head) is the tool.
  return {
    kind: 'sharetv',
    streamUrl,
    title,
    contentTitle: contentTitle || ((share.kind !== 'static' && (share.mode === 'range' || (share.mode !== 'programs' && !!share.channel_id))) ? null : title),
    programmeDescription,
    // Static/event and selected-programme shares rotate EPG without changing media.
    shareTvMetadata: true,
    shareTvChannel: share.kind !== 'static' && (share.mode === 'range' || (share.mode !== 'programs' && !!share.channel_id)),
    thumbnail,
    channel,
    available: true,
    isLive: true,
    totalDurationSec: null
  };
}

function resolveDirect(raw, cfg) {
  if (!/^https?:\/\//i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const mediaExt = /\.(m3u8|m3u|mp4|mkv|ts)$/i.test(url.pathname);
  // Signed stream URL: recognize the known credential pairs. iptv-share uses
  // viewer/vsig; older builds used u/sig. Treat as opaque + direct (play with
  // ffmpeg, never through yt-dlp) if it carries a signing token.
  const signed =
    url.searchParams.has('sig') ||
    url.searchParams.has('vsig') ||
    (url.searchParams.has('u') && url.searchParams.has('sig'));
  if (!mediaExt && !signed) return null;
  // iptv-share pins signed stream URLs to ITS OWN server host
  // (e.g. http://localhost:8080/...). From the bot (often in Docker) that
  // host is a dead loopback and ffmpeg dies with ECONNREFUSED /
  // EADDRNOTAVAIL. When the URL is loopback-pinned and SHARETV_BASE points
  // elsewhere, rewrite to the base host (path + query preserved). Same rule
  // as resolveShareTv; a loopback base (bare-process deployment) is a no-op.
  const base = cfg && stripTrailingSlash(cfg.shareTvBase);
  let streamUrl = raw;
  if (base) {
    const baseHost = hostOf(base);
    const h = url.hostname.toLowerCase();
    if (
      baseHost &&
      (h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h)) &&
      h !== baseHost.toLowerCase()
    ) {
      streamUrl = new URL(url.pathname + url.search + url.hash, base).toString();
    }
  }
  // A direct URL may be a continuous live feed (.m3u8/.ts, iptv-share hls=1)
  // or a seekable VOD file (.mp4/.mkv). isLive drives scrub-vs-catchup.
  const live = isLiveLikeUrl(streamUrl);
  return { kind: 'direct', streamUrl, title: null, channel: null, available: true, isLive: live, totalDurationSec: null };
}

function lastNonEmptyLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : null;
}

function spawnYtdlp(cfg, args, timeoutMs, maxOutputBytes = Infinity) {
  const bin = String(cfg.ytdlpPath || 'yt-dlp').trim() || 'yt-dlp';
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: (err && err.message) || 'spawn failed', spawnErr: err });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let tooLarge = false;
    let outputBytes = 0;
    const timer = setTimeout(() => {
      if (proc.exitCode === null) {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch { }
      }
    }, timeoutMs);

    proc.stdout.on('data', (d) => {
      outputBytes += d.length;
      if (outputBytes > maxOutputBytes) {
        tooLarge = true;
        try { proc.kill('SIGKILL'); } catch { /* process already ended */ }
      } else if (!tooLarge) stdout += d.toString();
    });
    proc.stderr.on('data', (d) => { if (stderr.length < 65536) stderr += d.toString(); });
    let spawnErr = null;
    proc.on('error', (err) => { spawnErr = err; });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (spawnErr) return resolve({ ok: false, code: code == null ? -1 : code, stdout, stderr, spawnErr, timedOut, tooLarge });
      resolve({ ok: code === 0 && !tooLarge, code, stdout, stderr, timedOut, tooLarge });
    });
  });
}

async function resolveYoutubePlaylist(raw, cfg = {}) {
  const id = youtubePlaylistId(raw);
  if (!id) return null;
  const url = `https://www.youtube.com/playlist?list=${id}`;
  const timeoutMs = Math.max(20000, Number(cfg.ytdlpTimeoutMs) || 20000);
  const lookup = cookies => spawnYtdlp(cfg, [
    '--js-runtimes', 'node', '--flat-playlist', '--dump-single-json', '--no-warnings',
    ...(cookies && cfg.ytdlpCookiesFile ? ['--cookies', cfg.ytdlpCookiesFile] : []), url
  ], timeoutMs, 4 * 1024 * 1024);
  let result = await lookup(false);
  if (!result.ok && !result.spawnErr && !result.timedOut && !result.tooLarge && cfg.ytdlpCookiesFile) {
    result = await lookup(true);
  }
  if (result.spawnErr?.code === 'ENOENT') return { kind: 'youtube-playlist', available: false, note: M.YTDLP_BINARY_MISSING };
  if (result.tooLarge) return { kind: 'youtube-playlist', available: false, note: 'YouTube playlist metadata is too large.' };
  if (!result.ok) return { kind: 'youtube-playlist', available: false,
    note: M.YTDLP_RESOLVE_FAILED(result.timedOut ? 'playlist lookup timed out' : lastNonEmptyLine(result.stderr)) };
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* malformed or truncated playlist */ }
  if (!Array.isArray(data?.entries)) return { kind: 'youtube-playlist', available: false, note: 'Could not read YouTube playlist entries.' };
  if (data.entries.length > 500) return { kind: 'youtube-playlist', available: false,
    note: 'Playlist exceeds the 500-item safety limit.' };
  const entries = data.entries.flatMap(entry => {
    if (!entry || ['private', 'needs_auth', 'unavailable'].includes(entry.availability)) return [];
    const videoId = String(entry.id || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return [];
    return [{ sourceInput: `https://www.youtube.com/watch?v=${videoId}`,
      title: typeof entry.title === 'string' ? entry.title : 'YouTube video',
      thumbnail: thumbnailUrl(entry.thumbnail) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      totalDurationSec: Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : null }];
  });
  return entries.length ? { kind: 'youtube-playlist', available: true,
    title: typeof data.title === 'string' ? data.title : null, entries,
    skipped: data.entries.length - entries.length }
    : { kind: 'youtube-playlist', available: false, note: 'This YouTube playlist has no playable entries.' };
}

// True when a direct http(s) media URL is a CONTINUOUS live feed (HLS .m3u8
// playlist or MPEG-TS) rather than a seekable VOD file. Used to set a piece's
// isLive flag (live → $catchup, non-live/VOD → $scrub). Never throws.
function isLiveLikeUrl(raw) {
  try {
    const u = new URL(String(raw));
    const p = u.pathname.toLowerCase();
    if (/\.(m3u8|ts)$/.test(p)) return true;
    // ShareTV's signed MPEG-TS endpoint has no media-file extension.
    if (/^\/api\/public\/stream\/[a-z0-9_-]+\/?$/.test(p)) return true;
    // iptv-share HLS endpoints use a query flag rather than a .m3u8 extension.
    if (u.searchParams.has('hls')) return true;
    return false;
  } catch {
    return false;
  }
}

// Parse a YouTube-style start offset out of a URL query string. Returns a
// non-negative integer number of SECONDS, or null when absent/unparseable.
// Priority: t, then st, then start (vq is ignored). Never throws.
// Accepts `120` (seconds), `1h2m3s`, `2m30s`, `90s`, `30m`, etc.
function parseStartTime(raw) {
  try {
    let u;
    try {
      u = new URL(String(raw));
    } catch {
      return null;
    }
    let value = null;
    for (const key of ['t', 'st', 'start']) {
      const v = u.searchParams.get(key);
      if (v != null && v !== '') {
        value = v;
        break;
      }
    }
    if (value == null) return null;
    const s = String(value).trim();

    if (/^\d+$/.test(s)) {
      const n = Number.parseInt(s, 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }

    // Compound duration: a sequence of <number><h|m|s> tokens, nothing else.
    const re = /\d+[hms]/gi;
    const parts = s.match(re);
    if (!parts || s.replace(re, '').trim() !== '') return null;
    let total = 0;
    for (const part of parts) {
      const num = Number.parseInt(part, 10);
      const unit = part.slice(-1).toLowerCase();
      if (!Number.isFinite(num)) return null;
      if (unit === 'h') total += num * 3600;
      else if (unit === 'm') total += num * 60;
      else total += num;
    }
    return total;
  } catch {
    return null;
  }
}

// Parse a SIGNED duration token into seconds, or null when invalid. Accepts a
// leading `+` or `-` sign (default `+`), then either a bare integer (seconds)
// or a compound `<n><h|m|s>` sequence. This is the mirror of parseStartTime
// with a sign, and is the shared parser for $scrub (+10m, -90s, +1h30m, +120).
function parseSignedDuration(raw) {
  try {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    let sign = 1;
    let body = s;
    if (/^[+-]/.test(s)) {
      sign = s[0] === '-' ? -1 : 1;
      body = s.slice(1);
    }
    if (!body) return null;
    if (/^\d+$/.test(body)) {
      const n = Number.parseInt(body, 10);
      return Number.isFinite(n) ? sign * n : null;
    }
    // Compound duration: a sequence of <number><h|m|s> tokens, nothing else.
    const re = /\d+[hms]/gi;
    const parts = body.match(re);
    if (!parts || body.replace(re, '').trim() !== '') return null;
    let total = 0;
    for (const part of parts) {
      const num = Number.parseInt(part, 10);
      const unit = part.slice(-1).toLowerCase();
      if (!Number.isFinite(num)) return null;
      if (unit === 'h') total += num * 3600;
      else if (unit === 'm') total += num * 60;
      else total += num;
    }
    return sign * total;
  } catch {
    return null;
  }
}

// --dump-json probe: returns the raw spawn result; parsing happens in
// resolveYtdlp so tests can stub stdout.
function ytdlpDumpJson(cfg, url, useCookies = false, playerClient = null) {
  const timeoutMs = Number.isFinite(cfg.ytdlpTimeoutMs) && cfg.ytdlpTimeoutMs > 0 ? cfg.ytdlpTimeoutMs : 20000;
  // The image already includes Node. Let current yt-dlp use it for YouTube's
  // player challenges so format discovery does not silently return a reduced
  // set with the "no supported JavaScript runtime" warning.
  const args = ['--js-runtimes', 'node', '--dump-json', '--no-playlist'];
  if (useCookies && cfg.ytdlpCookiesFile) {
    if (playerClient) args.push('--extractor-args', `youtube:player_client=${playerClient}`);
    args.push('--cookies', cfg.ytdlpCookiesFile);
  }
  args.push(url);
  return spawnYtdlp(cfg, args, timeoutMs);
}

function musicChapters(data, durationSec) {
  if (!Array.isArray(data) || data.length < 2) return null;
  const chapters = data.slice(0, 200).map(entry => {
    const startSec = Number(entry?.start_time);
    const endSec = Number(entry?.end_time);
    const title = String(entry?.title || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!Number.isFinite(startSec) || startSec < 0 || !title ||
        Number.isFinite(durationSec) && startSec >= durationSec) return null;
    return { startSec, endSec: Number.isFinite(endSec) && endSec > startSec ? endSec : null, title };
  }).filter(Boolean).sort((a, b) => a.startSec - b.startSec);
  const unique = chapters.filter((chapter, index) => index === 0 || chapter.startSec > chapters[index - 1].startSec);
  if (unique.length < 2) return null;
  return unique.map((chapter, index) => {
    const upper = unique[index + 1]?.startSec ?? durationSec ?? null;
    return { title: chapter.title, startSec: chapter.startSec,
      endSec: upper == null ? chapter.endSec : Math.min(chapter.endSec ?? upper, upper) };
  });
}

// vcodec preference: lower index = better; unknown vcodec codes sort last.
// yt-dlp sometimes reports fourcc-style codes (avc1.640028, hev1.1.6...) —
// normalize the common prefixes to canonical names for ranking purposes.
const VCODEC_PRIORITY = ['h264', 'h265', 'vp9', 'vp8', 'av1'];
const VCODEC_FOURCC_ALIAS = {
  avc1: 'h264', avc3: 'h264',
  hev1: 'h265', hvc1: 'h265',
  vp09: 'vp9', av01: 'av1'
};

function normalizeVcodec(value) {
  const v = String(value || '').toLowerCase();
  for (const [prefix, name] of Object.entries(VCODEC_FOURCC_ALIAS)) {
    if (v === prefix || v.startsWith(prefix + '.') || v.startsWith(prefix + '-')) return name;
  }
  return v;
}

function vcodecRank(format) {
  const idx = VCODEC_PRIORITY.indexOf(normalizeVcodec(format && format.vcodec));
  return idx === -1 ? VCODEC_PRIORITY.length : idx;
}

// Comparator: better candidate first (returns negative when a wins).
// Resolution matters more than codec preference because every source is
// re-encoded for Discord. Prefer the codec only at the same resolution.
function compareFormats(a, b) {
  const ha = Number.isFinite(a.height) ? a.height : 0;
  const hb = Number.isFinite(b.height) ? b.height : 0;
  if (ha !== hb) return hb - ha;
  const va = vcodecRank(a);
  const vb = vcodecRank(b);
  if (va !== vb) return va - vb;
  const ta = Number.isFinite(a.tbr) ? a.tbr : 0;
  const tb = Number.isFinite(b.tbr) ? b.tbr : 0;
  return tb - ta;
}

// Audio-language preference rank: lower = better. Orders
//   preferred (lowest, by position in preferredLangs)
//   -> unknown / original ('none' / '' / 'und' / absent)
//   -> known but non-preferred language, ordered by YouTube's own
//      language_preference (lower = more preferred), then alphabetically so
//      the tier is deterministic.
const LANG_UNKNOWN_RANK = 1000;
const LANG_NONPREFERRED_BASE_RANK = 2000;
function langPreferenceRank(format) {
  const raw = format && (format.language_preference ?? format.lang_preference);
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : Infinity;
}
// A language code matches a preference when it equals it, or starts with the
// preference followed by '-' (e.g. 'en-US' matches 'en'). Keeps the
// comparison simple and predictable; three-letter tags ('eng') match their
// two-letter primary subtag. Never throws.
function langMatchesPreference(p, lang) {
  if (!p) return false;
  const pLow = String(p).trim().toLowerCase();
  if (!pLow || !lang) return false;
  if (pLow === lang) return true;
  if (lang.startsWith(pLow + '-')) return true;
  const primaryOf = (s) => (s.length >= 3 ? s.slice(0, 2) : s);
  if (pLow.length === 2 && primaryOf(lang) === pLow) return true;
  return false;
}
function langRank(format, preferredLangs) {
  // The real yt-dlp format field is `language` (e.g. "en", "ar", "en-US");
  // `alang` is kept as a defensive fallback, but is absent from real dumps.
  const raw = (format && (format.language || format.alang)) || '';
  const lang = String(raw == null ? '' : raw).trim().toLowerCase();
  const prefs = Array.isArray(preferredLangs) ? preferredLangs : [];
  if (prefs.length > 0 && lang !== '') {
    for (let i = 0; i < prefs.length; i += 1) {
      const p = String(prefs[i] == null ? '' : prefs[i]).trim().toLowerCase();
      if (!p) continue;
      // Simple, predictable match (see langMatchesPreference): exact, 'en-US'
      // vs 'en', or a three-letter tag ('eng') against its 2-letter subtag.
      if (langMatchesPreference(p, lang)) return i;
    }
  }
  if (lang === '' || lang === 'none' || lang === 'und') return LANG_UNKNOWN_RANK;
  return LANG_NONPREFERRED_BASE_RANK;
}

// Comparator for COMBINED A+V formats (HLS/DASH manifests or direct files).
// Language preference first (so a preferred-language track beats a foreign
// dub even at higher bitrate); then, when NOTHING is preferred and both tracks
// land in the non-preferred tier, YouTube's own language_preference (lower =
// more preferred; -1/absent = unknown, sorted last); then vcodec/height/
// bitrate so video quality is still respected. Pure-video comparisons keep
// using compareFormats (language must not distort video-track ordering).
function compareAVFormats(a, b, preferredLangs) {
  const la = langRank(a, preferredLangs);
  const lb = langRank(b, preferredLangs);
  if (la !== lb) return la - lb;
  if (la >= LANG_NONPREFERRED_BASE_RANK) {
    // Unknown (-1/absent) sorts last; otherwise the lower preference wins.
    const pa = langPreferenceRank(a);
    const pb = langPreferenceRank(b);
    if (pa !== Infinity && pb !== Infinity && pa !== pb) return pa > pb ? 1 : -1;
    if (pa !== pb) {
      // One known, one unknown: the known (finite) preference wins.
      if (pa === Infinity) return 1;
      if (pb === Infinity) return -1;
    }
  }
  return compareFormats(a, b);
}

// Select the best audio track. Semantics (desired behavior):
//   1. Prefer a track whose language is in preferredLangs (earlier = stronger),
//      choosing the highest bitrate among preferred-language candidates.
//   2. Else, when nothing is preferred, prefer the track with the best
//      language_preference (lower = more preferred; -1/absent = last), then
//      the highest bitrate.
//   3. Final tie-break is always the highest bitrate (tbr).
// Returns the winning format object (or null when no candidates).
function pickBestAudio(candidates, preferredLangs) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const prefRank = (format) => {
    const r = langPreferenceRank(format);
    return r === Infinity ? 0 : r; // -1 / unknown sort LAST (>= real prefs incl. 0)
  };
  let best = null;
  let bestKey = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    // key: [langRank(ascending), platform language_preference(ascending,
    // unknown last), -tbr(descending bitrate), original index] — all
    // compared ascending, so the FIRST minimum wins; tbr is the final key.
    const key = [
      langRank(cand, preferredLangs),
      prefRank(cand),
      -(Number.isFinite(cand.tbr) ? cand.tbr : 0),
      i
    ];
    if (!best) { best = cand; bestKey = key; continue; }
    let less = false;
    for (let k = 0; k < key.length; k += 1) {
      if (key[k] < bestKey[k]) { less = true; break; }
      if (key[k] > bestKey[k]) break;
    }
    if (less) { best = cand; bestKey = key; }
  }
  return best;
}

function isCombined(format) {
  return format && format.vcodec !== 'none' && format.acodec !== 'none';
}

// The selected output raster governs YouTube input selection. An explicitly
// configured provider cap remains a ceiling, including when output is 4K.
function youtubeSourceHeight(config = {}) {
  const output = Number(config.streamHeight) > 0 ? Number(config.streamHeight) : 1080;
  const explicit = config.sourceMaxHeightExplicit !== false && Number(config.sourceMaxHeight) > 0;
  return Math.round(explicit ? Math.min(output, Number(config.sourceMaxHeight)) : output);
}

async function resolveYtdlp(raw, cfg) {
  const config = cfg || {};
  verboseLog(config, 'resolving via yt-dlp');
  // Preferred audio-language codes (default English). loadConfig always hands
  // us an array; normalize defensively (string -> [string]) and fall back to
  // ['en'] when the key is absent (e.g. hand-built test configs).
  let preferredLangs = config.audioLang;
  if (typeof preferredLangs === 'string') preferredLangs = [preferredLangs];
  if (!Array.isArray(preferredLangs)) preferredLangs = ['en'];
  // Public YouTube formats can differ from logged-in formats. Use the public
  // set when available, and authenticate only for videos that require it.
  let res = await ytdlpDumpJson(config, raw);
  // Cookies only help when the extractor explicitly asks for authentication.
  // Generic "unsupported URL" failures must move on to browser capture.
  const authRequired = /(?:sign[ -]?in|log[ -]?in|authentication|cookies? required|confirm your age|age.restricted)/i
    .test(String(res.stderr || ''));
  if (!res.ok && !res.spawnErr && !res.timedOut && config.ytdlpCookiesFile && authRequired) {
    verboseLog(config, 'public yt-dlp lookup failed; retrying with cookies');
    res = await ytdlpDumpJson(config, raw, true);
    // Let yt-dlp choose its authenticated clients first. Safari can recover
    // some age-restricted videos, but forcing it can hide every playable format.
    if (!res.ok && !res.spawnErr && !res.timedOut && isYoutubeUrl(raw) &&
        /(?:requested format.*not available|no (?:video )?formats|only images|confirm your age|age.restricted)/i.test(String(res.stderr || ''))) {
      verboseLog(config, 'authenticated yt-dlp lookup failed; retrying with Safari client');
      res = await ytdlpDumpJson(config, raw, true, 'web_safari');
    }
  }

  if (res.spawnErr) {
    if (res.spawnErr.code === 'ENOENT') return { kind: 'ytdlp', available: false, note: M.YTDLP_BINARY_MISSING };
    return { kind: 'ytdlp', available: false, note: M.YTDLP_RESOLVE_FAILED(res.spawnErr.message) };
  }
  if (res.timedOut) {
    return { kind: 'ytdlp', available: false, note: M.YTDLP_RESOLVE_FAILED(`timed out after ${cfg.ytdlpTimeoutMs || 20000}ms`) };
  }
  if (!res.ok) {
    const detail = lastNonEmptyLine(res.stderr);
    return { kind: 'ytdlp', available: false, note: M.YTDLP_RESOLVE_FAILED(detail) };
  }

  // --dump-json: first line is the entry JSON object. Fall back to scanning
  // subsequent lines for the first one that parses to an object.
  let data = null;
  const lines = String(res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed;
        break;
      }
    } catch {
      // keep scanning
    }
  }
  if (!data) {
    return { kind: 'ytdlp', available: false, note: M.YTDLP_RESOLVE_FAILED('could not parse yt-dlp output') };
  }

  const startOffsetSec = parseStartTime(raw);
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const sourceMaxHeight = isYoutubeUrl(raw) || /^(?:ytsearch|youtube):/i.test(raw)
    ? youtubeSourceHeight(config)
    : Number.isFinite(config.sourceMaxHeight) && config.sourceMaxHeight > 0
    ? Math.round(config.sourceMaxHeight)
    : 1080;
  // Prefer tracks at or below the output raster. If a provider exposes only
  // a larger rendition, retain it as a fallback instead of rejecting a
  // playable source outright.
  const cappedFormats = formats.filter((format) => {
    if (!format || format.vcodec === 'none') return true;
    return !Number.isFinite(format.height) || format.height <= sourceMaxHeight;
  });
  const selectableFormats = cappedFormats.some(format => format && format.vcodec !== 'none')
    ? cappedFormats
    : formats;
  const isLive = data.is_live === true || data.live_status === 'is_live';

  // "progressive" = a direct http(s) URL for a seekable file (not a manifest).
  // Two signals, in order:
  //   1. `protocol` from yt-dlp: 'https' / 'http' mean direct transfer;
  //      'm3u8_native' (DASH-over-HLS) and similar are manifests and are
  //      rejected. If `protocol` is absent (some tools/sources), fall back.
  //   2. URL shape: any .m3u8 / explicit hls_variant|hls_playlist manifest
  //      path is rejected unconditionally.
  const PROGRESSIVE_PROTOCOLS = new Set(['https', 'http']);
  const looksProgressive = (format) => {
    const proto = String(format && format.protocol || '').toLowerCase();
    if (proto && !PROGRESSIVE_PROTOCOLS.has(proto)) return false;
    const u = (format && format.url) || '';
    if (/\.m3u8(\?|&|#|$)/i.test(u)) return false;
    if (/\/index\.m3u8\b/i.test(u)) return false;
    if (/api\/manifest\/(hls_variant|hls_playlist)\b/i.test(u)) return false;
    return true;
  };

  // 1) Preferred: a combined A+V manifest (HLS/M3U8/DASH manifest) — progressive.
  let bestManifest = null;
  // 2) Next: a combined A+V single progressive URL (direct http(s) file).
  let bestDirect = null;
  for (const format of selectableFormats) {
    if (!isCombined(format)) continue;
    const hasHlsUrl = typeof format.url === 'string' && format.url.length > 0 && (/^m3u8(?:_native)?$/i.test(format.protocol || '') || /\.m3u8(?:[?#]|$)/i.test(format.url));
    const hasManifest = typeof format.manifest_url === 'string' && format.manifest_url.length > 0;
    const hasDirect = typeof format.url === 'string' && format.url.length > 0;
    if (hasManifest || hasHlsUrl) {
      if (!bestManifest || compareAVFormats(format, bestManifest, preferredLangs) < 0) bestManifest = format;
    } else if (hasDirect && looksProgressive(format)) {
      if (!bestDirect || compareAVFormats(format, bestDirect, preferredLangs) < 0) bestDirect = format;
    }
  }

  const vodDuration = !isLive && Number.isFinite(data.duration) && data.duration > 0 ? Math.round(data.duration) : null;
  const thumbnail = thumbnailUrl(data.thumbnail || data.thumbnails?.at(-1)?.url);
  const chapters = config.musicMode === true && !isLive ? musicChapters(data.chapters, vodDuration) : null;

  // A low combined rendition must not hide a sharper playable split pair.
  // Keep the existing transport preference when resolutions are equal.
  const youtube = isYoutubeUrl(raw) || /^(?:ytsearch|youtube):/i.test(raw);
  const hasDirectAudio = selectableFormats.some(f => f?.acodec && f.acodec !== 'none' && f.url && looksProgressive(f));
  const hasHlsAudio = selectableFormats.some(f => f?.vcodec === 'none' && f.acodec && f.acodec !== 'none' && isYoutubeHlsUrl(f.url));
  const bestPlayableHeight = youtube ? Math.max(0, ...selectableFormats.filter(f =>
    f?.vcodec && f.vcodec !== 'none' && f.url &&
    (isCombined(f) || (looksProgressive(f) && hasDirectAudio) || (!isLive && isYoutubeHlsUrl(f.url) && hasHlsAudio)))
    .map(f => Number(f.height) || 0)) : 0;

  if (bestManifest && (!youtube || (Number(bestManifest.height) || 0) >= bestPlayableHeight)) {
    // Preserve the selected HLS rendition rather than reopening its adaptive
    // master. Some extractors expose only the rendition URL.
    const streamUrl = bestManifest.url && (/^m3u8(?:_native)?$/i.test(bestManifest.protocol || '') || /\.m3u8(?:[?#]|$)/i.test(bestManifest.url) || isYoutubeHlsUrl(bestManifest.url))
      ? bestManifest.url : bestManifest.manifest_url;
    return {
      kind: 'ytdlp',
      streamType: 'single',
      streamUrl,
      title: data.title || null, ...ytdlpPresence(data, raw),
      thumbnail,
      available: true,
      startOffsetSec,
      isLive,
      totalDurationSec: vodDuration,
      chapters,
      note: 'combined A+V manifest (progressive, zero-disk)'
    };
  }

  // YouTube's direct files require bounded HTTP ranges to avoid throttling.
  // FFmpeg 7.1 does not implement yt-dlp's http_chunk_size download setting.
  // Prefer the provider's finite segmented rendition when both tracks exist,
  // keeping FFmpeg's normal progressive reading and seeking (no local cache).
  if (!isLive) {
    const hls = selectableFormats.filter(f => isYoutubeHlsUrl(f?.url));
    const videos = hls.filter(f => f.vcodec && f.vcodec !== 'none').sort(compareFormats);
    // yt-dlp orders formats from worst to best. HLS audio often has no tbr;
    // prefer the later rendition on a tie instead of the low-rate first one.
    const audio = pickBestAudio(hls.filter(f => f.vcodec === 'none' && f.acodec !== 'none').reverse(), preferredLangs);
    const preferredAudio = pickBestAudio(selectableFormats.filter(f =>
      f?.vcodec === 'none' && f.acodec !== 'none' && f.url &&
      (looksProgressive(f) || isYoutubeHlsUrl(f.url))), preferredLangs);
    const video = videos[0];
    const directHeight = Math.max(0, ...selectableFormats
      .filter(f => f?.vcodec && f.vcodec !== 'none' && looksProgressive(f))
      .map(f => Number(f.height) || 0));
    if (video && audio && Number(video.height) >= directHeight &&
        (!preferredAudio || langRank(audio, preferredLangs) <= langRank(preferredAudio, preferredLangs))) {
      verboseLog(config, `YouTube VOD: segmented HLS ${video.height}p video + audio (progressive)`);
      return {
        kind: 'ytdlp', streamType: 'dash', videoUrl: video.url, audioUrl: audio.url,
        title: data.title || null, ...ytdlpPresence(data, raw), available: true, startOffsetSec, isLive,
        thumbnail,
        totalDurationSec: vodDuration,
        chapters,
        note: 'separate YouTube HLS A+V merged in-memory (progressive, zero-disk)'
      };
    }
  }

  if (bestDirect && (!youtube || (Number(bestDirect.height) || 0) >= bestPlayableHeight)) {
    return {
      kind: 'ytdlp',
      streamType: 'single',
      streamUrl: bestDirect.url,
      title: data.title || null, ...ytdlpPresence(data, raw),
      thumbnail,
      available: true,
      startOffsetSec,
      isLive,
      totalDurationSec: vodDuration,
      chapters,
      note: 'combined A+V stream (progressive, zero-disk)'
    };
  }

  // 3) True separate V+A (DASH): pick best video + best audio progressive URLs
  //    each. The streamManager merges them in-memory (progressive), so this
  //    never touches disk.
  let bestVideo = null;
  for (const format of selectableFormats) {
    if (!format || format.vcodec === 'none') continue;
    const hasDirect = typeof format.url === 'string' && format.url.length > 0;
    if (!hasDirect || !looksProgressive(format)) continue;
    if (!bestVideo || compareFormats(format, bestVideo) < 0) bestVideo = format;
  }
  // Audio: prefer pure audio-only (vcodec==='none'); fall back to a combined
  // A+V progressive url as a last resort. Language-aware: a preferred-language
  // track beats a higher-bitrate foreign dub (see pickBestAudio).
  const pickAudio = (format) => !format || format.acodec === 'none'
    ? null
    : ((typeof format.url === 'string' && format.url.length > 0 && looksProgressive(format)) ? format : null);
  const pureAudio = [];
  for (const format of selectableFormats) {
    if (!format || format.vcodec !== 'none') continue;
    const cand = pickAudio(format);
    if (cand) pureAudio.push(cand);
  }
  let bestAudio = pickBestAudio(pureAudio, preferredLangs);
  if (!bestAudio) {
    const combinedAudio = [];
    for (const format of selectableFormats) {
      if (format && format.vcodec !== 'none') {
        const cand = pickAudio(format);
        if (cand) combinedAudio.push(cand);
      }
    }
    bestAudio = pickBestAudio(combinedAudio, preferredLangs);
  }
  if (bestAudio && config.verbose) {
    const audLang = String((bestAudio.language || bestAudio.alang) || '?');
    const audTbr = Number.isFinite(bestAudio.tbr) ? bestAudio.tbr : 'n/a';
    const audPref = bestAudio.language_preference != null ? bestAudio.language_preference : 'n/a';
    log('info', `audio track selected: language=${audLang} language_preference=${audPref} tbr=${audTbr} (prefs=${JSON.stringify(preferredLangs)})`);
  }

  if (bestVideo && bestAudio) {
    if (config.verbose) {
      log('info', `video track selected: codec=${normalizeVcodec(bestVideo.vcodec)} ` +
        `height=${bestVideo.height || '?'} tbr=${bestVideo.tbr || 'n/a'} maxHeight=${sourceMaxHeight}`);
    }
    return {
      kind: 'ytdlp',
      streamType: 'dash',
      videoUrl: bestVideo.url,
      audioUrl: bestAudio.url,
      title: data.title || null, ...ytdlpPresence(data, raw),
      thumbnail,
      available: true,
      startOffsetSec,
      isLive,
      totalDurationSec: vodDuration,
      chapters,
      note: 'separate A+V merged in-memory (progressive, zero-disk)'
    };
  }

  // Some YouTube Live events expose only separate HLS renditions. They are
  // continuous, progressively read playlists, not files to download. Keep
  // direct tracks preferred for live, then merge HLS audio/video in FFmpeg.
  if (isLive) {
    const hls = selectableFormats.filter(f => isYoutubeHlsUrl(f?.url));
    const video = hls.filter(f => f.vcodec && f.vcodec !== 'none').sort(compareFormats)[0];
    const audio = pickBestAudio(hls.filter(f => f.vcodec === 'none' && f.acodec !== 'none').reverse(), preferredLangs);
    if (video && audio) {
      verboseLog(config, `YouTube Live: separate HLS ${video.height || '?'}p video + audio`);
      return {
        kind: 'ytdlp', streamType: 'dash', videoUrl: video.url, audioUrl: audio.url,
        title: data.title || null, ...ytdlpPresence(data, raw), thumbnail, available: true, startOffsetSec,
        isLive: true, totalDurationSec: null, chapters: null,
        note: 'separate live HLS A+V merged in-memory (progressive, zero-disk)'
      };
    }
  }

  return { kind: 'ytdlp', available: false, note: M.STREAM_NO_PROGRESSIVE };
}

function jellyfinDownload(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const match = /^(.*)\/Items\/([a-f0-9]{32})\/Download\/?$/i.exec(url.pathname);
    if (!match) return null;
    const keys = [...url.searchParams.keys()].filter(name => /^(apikey|api_key)$/i.test(name));
    const token = url.searchParams.get('ApiKey') ?? (keys.length ? url.searchParams.get(keys[0]) : null);
    for (const key of keys) url.searchParams.delete(key);
    if (token !== null) url.searchParams.set('ApiKey', token);
    return { url, prefix: match[1], itemId: match[2], token };
  } catch { return null; }
}

async function resolveJellyfinMetadata(raw, fetchImpl = fetch) {
  const source = jellyfinDownload(raw);
  if (!source) return null;
  const itemUrl = new URL(source.url);
  itemUrl.pathname = `${source.prefix}/Items/${source.itemId}`;
  itemUrl.search = '';
  if (source.token) itemUrl.searchParams.set('ApiKey', source.token);
  try {
    const response = await fetchImpl(itemUrl.toString(), {
      headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(3500)
    });
    if (!response.ok || Number(response.headers.get('content-length')) > 256 * 1024) return null;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) return null;
      chunks.push(chunk);
    }
    const item = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!item || typeof item !== 'object' || String(item.Id || '').toLowerCase() !== source.itemId.toLowerCase()) return null;
    const name = typeof item.Name === 'string' ? item.Name.trim().slice(0, 200) : '';
    const series = typeof item.SeriesName === 'string' ? item.SeriesName.trim().slice(0, 120) : '';
    const title = series && name ? `${series} — ${name}` : name || series || null;
    const ticks = Number(item.RunTimeTicks);
    const totalDurationSec = Number.isFinite(ticks) && ticks > 0 ? Math.round(ticks / 10000000) : null;
    let imageId = null;
    let imageType = 'Primary';
    if (item.ImageTags?.Primary) imageId = source.itemId;
    else if (item.ImageTags?.Thumb) { imageId = source.itemId; imageType = 'Thumb'; }
    else if (/^[a-f0-9]{32}$/i.test(String(item.ParentPrimaryImageItemId || ''))) imageId = item.ParentPrimaryImageItemId;
    else if (/^[a-f0-9]{32}$/i.test(String(item.SeriesId || '')) && item.SeriesPrimaryImageTag) imageId = item.SeriesId;
    let thumbnail = null;
    if (imageId) {
      const imageUrl = new URL(source.url);
      imageUrl.pathname = `${source.prefix}/Items/${imageId}/Images/${imageType}`;
      imageUrl.search = '';
      imageUrl.searchParams.set('maxWidth', '640');
      if (source.token) imageUrl.searchParams.set('ApiKey', source.token);
      thumbnail = imageUrl.toString();
    }
    return { title, totalDurationSec, thumbnail, ...jellyfinPresence(item) };
  } catch { return null; }
}

// The opaque queue reference is safe to retain; authenticated playback URLs
// are created only inside the worker when the entry reaches playback.
function jellyfinResolved(item, catalog) {
  const presence = jellyfinPresence({ Name: item.title, Type: item.type, SeriesName: item.seriesTitle,
    ProductionYear: item.year, ParentIndexNumber: item.seasonNumber, IndexNumber: item.episodeNumber,
    Overview: item.overview });
  return { kind: 'jellyfin', sourceKind: 'jellyfin', available: true,
    streamUrl: catalog.downloadUrl(item.id), title: item.title, contentTitle: item.title,
    totalDurationSec: item.durationSec ?? null, thumbnail: null, isLive: false, ...presence };
}

async function resolveSource(input, config) {
  const cfg = config || {};
  const raw = String(input || '').trim();
  if (!raw) return { kind: 'unknown', available: false, note: M.SOURCE_UNRECOGNIZED };

  if (/^jellyfin:/i.test(raw)) {
    if (cfg.allowJellyfinReference !== true) return { kind: 'jellyfin', available: false, note: 'Use the Jellyfin catalog to queue this item.' };
    try {
      const catalog = require('../jellyfinCatalog').createJellyfinCatalog();
      const item = await catalog.item(raw.slice('jellyfin:'.length));
      if (!['Movie', 'Episode', 'Video', 'MusicVideo', 'Audio'].includes(item.type)) throw new Error('Unsupported item');
      return jellyfinResolved(item, catalog);
    } catch { return { kind: 'jellyfin', available: false, note: 'Jellyfin item is unavailable.' }; }
  }
  const playlist = await resolveYoutubePlaylist(raw, cfg);
  if (playlist) return playlist;

  const sharetv = await resolveShareTv(raw, cfg);
  if (sharetv) return sharetv;

  // Guard: /s/<slug> links (and bare slugs) are share pages, never playable
  // media for yt-dlp. Reaching here means the slug could not be detected
  // (SHARETV_BASE unset, or host mismatch) — bail with a helpful note instead
  // of a misleading "yt-dlp could not resolve that URL".
  if (looksLikeShareTv(raw)) {
    return { kind: 'sharetv', available: false, note: M.SHARETV_BASE_UNSET };
  }

  const direct = resolveDirect(raw, cfg);
  if (direct) return direct;

  const isHttp = /^https?:\/\//i.test(raw);
  const isPrefixed = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/.test(raw);
  const jellyfin = jellyfinDownload(raw);
  if (jellyfin) {
    const metadataRequest = resolveJellyfinMetadata(raw);
    const playback = await resolveYtdlp(jellyfin.url.toString(), cfg);
    // Metadata must not turn a slow item API into a slow playback command.
    let graceTimer;
    const metadata = await Promise.race([
      metadataRequest,
      new Promise(resolve => { graceTimer = setTimeout(() => resolve(null), 500); })
    ]);
    clearTimeout(graceTimer);
    return playback.available && metadata
      ? { ...playback, presenceTitle: metadata.presenceTitle, presenceDetails: metadata.presenceDetails, sourceKind: 'jellyfin', contentTitle: metadata.title || playback.title, title: metadata.title || playback.title,
        thumbnail: metadata.thumbnail || playback.thumbnail,
        totalDurationSec: metadata.totalDurationSec ?? playback.totalDurationSec }
      : { ...playback, presenceTitle: null, presenceDetails: null, sourceKind: 'jellyfin', contentTitle: playback.title };
  }
  if (isHttp || isPrefixed) {
    const resolved = await resolveYtdlp(raw, cfg);
    if (resolved.available && (isYoutubeUrl(raw) || /^(?:ytsearch|youtube):/i.test(raw))) {
      resolved.youtubeSourceHeight = youtubeSourceHeight(cfg);
      resolved.youtubeResolvedAt = Date.now();
    }
    // YouTube stays on yt-dlp even after authentication fails. Preserve its
    // failure detail so cookie/extractor problems are visible to the caller.
    if (resolved.available || !isHttp || isYoutubeUrl(raw)) return { ...resolved, sourceKind: isYoutubeUrl(raw) || /^(?:ytsearch|youtube):/i.test(raw) ? 'youtube' : resolved.sourceKind || resolved.kind };
    if (isTwitchUrl(raw)) {
      const note = String(resolved.note || '');
      const failureKind = /no_cdm_specified|DRM|protected content/i.test(note) ? 'protected-playback'
        : /not (?:currently )?live|offline/i.test(note) ? 'offline'
          : /subscriber.only|subscription|unauthorized_entitlements|geo.?restrict|not available in your/i.test(note) ? 'restricted'
            : /does not exist|not found/i.test(note) ? 'unavailable'
              : /not installed/i.test(note) ? 'extractor-unavailable'
                : /timed? ?out/i.test(note) ? 'timeout' : 'unsupported';
      const notes = {
        'protected-playback': 'Twitch requires protected playback (no_cdm_specified: a content decryption module); this stream cannot be played by the bot.',
        offline: 'This Twitch channel is offline.',
        restricted: 'This Twitch stream requires access that is unavailable to the bot (subscription, account entitlement, or region).',
        unavailable: 'This Twitch channel does not exist or is unavailable.',
        'extractor-unavailable': 'yt-dlp is not installed; check YTDLP_PATH for native Twitch playback.',
        timeout: 'Twitch resolution timed out in yt-dlp. Try again or check network access.',
        unsupported: 'yt-dlp could not resolve this Twitch stream. The bot supports native Twitch playback only.'
      };
      return { kind: 'ytdlp', sourceKind: 'twitch', available: false, failureKind, note: notes[failureKind] };
    }
    if (cfg.browserFallback === false) {
      console.log('[streambot]', 'Chromium fallback skipped: disabled');
      return { ...resolved, failureKind: 'browser-disabled',
        note: 'yt-dlp could not resolve this page. Chromium fallback is disabled; enable STREAMBOT_BROWSER_FALLBACK to try HTML5 video capture.' };
    }
    verboseLog(cfg, 'yt-dlp could not resolve page; probing Chromium');
    const browser = await require('./browserStream').probeBrowser(raw, cfg);
    if (browser) return browser;
    return { kind: 'browser', available: false, failureKind: 'browser-error',
      note: 'yt-dlp could not resolve this page; Chromium fallback did not find a playable video. Check that the page plays in a browser.' };
  }

  return { kind: 'unknown', available: false, note: M.SOURCE_UNRECOGNIZED };
}

module.exports = {
  youtubeSourceHeight,
  resolveSource,
  getShareTvPreview,
  getShareTvScheduleHint,
  resolveYoutubePlaylist,
  youtubePlaylistId,
  // Exposed for tests / advanced consumers:
  resolveShareTv,
  resolveDirect,
  resolveYtdlp,
  resolveJellyfinMetadata,
  jellyfinResolved,
  isYoutubeHlsUrl,
  looksLikeShareTv,
  // primitives (used by tests and advanced consumers):
  spawnYtdlp,
  ytdlpDumpJson,
  parseStartTime,
  parseSignedDuration,
  isLiveLikeUrl,
  // audio-format selection primitives (unit-tested directly):
  langRank,
  compareAVFormats
};
