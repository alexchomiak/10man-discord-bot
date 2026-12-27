'use strict';

const crypto = require('node:crypto');
const { parseDashboardServerIds } = require('../workerChannels');
const { parseExternalChannels } = require('../externalChannels');

const TAG = '[streambot]';

function redactToken(str, token) {
  if (typeof str !== 'string') return String(str == null ? '' : str);
  for (const secret of [token, process.env.PIA_PASSWORD]) {
    if (secret) str = str.split(secret).join('***');
  }
  return str;
}

function parseBrowserUserAgent(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(value) || value.length > 1024) {
    throw new Error(`${TAG} STREAMBOT_BROWSER_USER_AGENT must be a single-line browser identifier of at most 1024 characters.`);
  }
  return value.trim();
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parsePositiveNumber(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeNumber(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseKbps(value, fallbackKbps) {
  if (typeof value !== 'string') return fallbackKbps;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(k|kb|kbit|kbps|m|mb|mbit|mbps)?$/i);
  if (!match) return fallbackKbps;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return fallbackKbps;
  const unit = (match[2] || '').toLowerCase();
  if (unit.startsWith('m')) return num * 1000;
  return num;
}

function normalizeBase(value) {
  const s = (value || '').trim();
  if (!s) return null;
  return s.replace(/\/+$/, '');
}

function parseHostList(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function parseLangList(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
}

function parseDiscordIdList(value) {
  if (value == null || String(value).trim() === '') return [];
  const ids = String(value).split(',').map((id) => id.trim()).filter(Boolean);
  const invalid = ids.find((id) => !/^\d+$/.test(id));
  if (invalid) throw new Error(`${TAG} SBOT_ALLOWED_USER_IDS must be a comma-separated list of numeric Discord user IDs.`);
  return [...new Set(ids)];
}

function parseBoolean(value, fallback = false) {
  if (value == null || String(value).trim() === '') return fallback;
  return String(value).trim().toLowerCase() === 'true';
}

function loadConfig() {
  const token = (process.env.SELF_BOT_TOKEN || '').trim();
  if (!token) {
    throw new Error(
      `${TAG} missing required env SELF_BOT_TOKEN. ` +
        `Set it to a Discord user token to run the selfbot (never printed, not written to disk).`
    );
  }

  const hardwareAccel = process.env.HARDWARE_ACCEL?.trim().toLowerCase() === 'true';
  const configuredEncoder = (process.env.STREAMBOT_VIDEO_ENCODER || '').trim().toLowerCase();
  const softwarePreset = (process.env.STREAMBOT_ENCODER_PRESET || '').trim().toLowerCase();
  const validSoftwarePresets = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo']);
  if (softwarePreset && !validSoftwarePresets.has(softwarePreset)) {
    throw new Error(`${TAG} STREAMBOT_ENCODER_PRESET must be a valid x264 preset.`);
  }
  const vaapiLevelRaw = (process.env.STREAMBOT_VAAPI_COMPRESSION_LEVEL || '').trim();
  if (vaapiLevelRaw && !/^(?:0|[1-9]\d*)$/.test(vaapiLevelRaw)) {
    throw new Error(`${TAG} STREAMBOT_VAAPI_COMPRESSION_LEVEL must be a non-negative integer.`);
  }
  const vaapiCompressionLevel = vaapiLevelRaw ? Number(vaapiLevelRaw) : null;
  if (vaapiCompressionLevel != null && !Number.isSafeInteger(vaapiCompressionLevel)) {
    throw new Error(`${TAG} STREAMBOT_VAAPI_COMPRESSION_LEVEL is too large.`);
  }
  const defaultWorkerId = (process.env.STREAMBOT_DEFAULT_ID || 'primary').trim() || 'primary';
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(defaultWorkerId)) throw new Error(`${TAG} invalid STREAMBOT_DEFAULT_ID '${defaultWorkerId}'.`);
  const workerId = (process.env.STREAMBOT_ID || defaultWorkerId).trim() || defaultWorkerId;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(workerId)) throw new Error(`${TAG} invalid STREAMBOT_ID '${workerId}'.`);
  const workerSuffix = workerId.toUpperCase().replace(/-/g, '_');
  const chatCommandsValue = process.env[`SBOT_CHAT_COMMANDS_${workerSuffix}`] ?? process.env.SBOT_CHAT_COMMANDS;
  const otelSampleRaw = process.env[`STREAMBOT_OTEL_SAMPLE_MS_${workerSuffix}`] ?? process.env.STREAMBOT_OTEL_SAMPLE_MS;
  const otelSampleValid = [250, 500, 1000].includes(Number(otelSampleRaw));

  return {
    token,
    workerId,
    defaultWorkerId,
    dashboardServerIds: parseDashboardServerIds(process.env.STREAM_DASHBOARD_SERVER_IDS),
    externalChannels: parseExternalChannels(process.env.STREAM_DASHBOARD_EXTERNAL_CHANNELS),
    playerPresenceApplicationId: (process.env.STREAMBOT_PRESENCE_APPLICATION_ID || process.env.DISCORD_CLIENT_ID || '').trim(),
    dashboardBaseUrl: (process.env.STREAM_DASHBOARD_BASE_URL || '').trim(),
    visualizerQuality: ['performance', 'ultra'].includes(process.env.STREAMBOT_VISUALIZER_QUALITY)
      ? process.env.STREAMBOT_VISUALIZER_QUALITY : 'balanced',
    musicVisualizer: parseBoolean(process.env.STREAMBOT_MUSIC_VISUALIZER, true),
    browserFallback: parseBoolean(process.env.STREAMBOT_BROWSER_FALLBACK, true),
    browserPath: (process.env.STREAMBOT_BROWSER_PATH || '').trim(),
    browserUserAgent: parseBrowserUserAgent(process.env.STREAMBOT_BROWSER_USER_AGENT),
    browserTimeoutMs: parsePositiveInt(process.env.STREAMBOT_BROWSER_TIMEOUT_MS, 20000),
    dashboardRandomCodes: parseBoolean(process.env.STREAM_DASHBOARD_RANDOM_CODES),
    dashboardAccessCode: Array.from({ length: 6 }, () => String.fromCharCode(97 + crypto.randomInt(26))).join(''),
    chatCommands: parseBoolean(chatCommandsValue, workerId.toLowerCase() === defaultWorkerId.toLowerCase()),
    brokerUrl: (process.env.STREAM_BROKER_URL || (process.env.STREAM_BROKER_SECRET || process.env.BROKER_SECRET ? 'ws://127.0.0.1:8090' : '')).trim(),
    brokerSecret: (process.env.STREAM_BROKER_SECRET || process.env.BROKER_SECRET || '').trim(),
    guildId: (process.env.SBOT_GUILD_ID || '').trim() || null,
    commandPrefix: (process.env.SBOT_COMMAND_PREFIX || '$').trim() || '$',
    // Per-frame/media telemetry and gateway diagnostics are intentionally
    // quiet unless the streambot operator opts in with VERBOSE=true.
    verbose: process.env.VERBOSE?.trim().toLowerCase() === 'true',
    otelMetrics: parseBoolean(process.env.STREAMBOT_OTEL_METRICS),
    otelSampleMs: otelSampleValid ? Number(otelSampleRaw) : 1000,
    otelSampleInvalid: otelSampleRaw != null && String(otelSampleRaw).trim() !== '' && !otelSampleValid,
    otelMetricsEndpoint: (process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ||
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim(),
    otelHeaders: (process.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS ||
      process.env.OTEL_EXPORTER_OTLP_HEADERS || '').trim(),
    // Empty keeps the existing open-command behavior. When populated, only
    // these Discord users may invoke the selfbot's prefix commands. This
    // setting is consumed only by src/streambot and never by the app bot.
    allowedUserIds: parseDiscordIdList(process.env.SBOT_ALLOWED_USER_IDS),
    streamChannelId: (process.env.STREAM_CHANNEL_ID || '').trim() || null,
    streamWidth: parsePositiveInt(process.env.STREAM_WIDTH, 1920),
    streamHeight: parsePositiveInt(process.env.STREAM_HEIGHT, 1080),
    streamFrameRate: parsePositiveNumber(process.env.STREAM_FRAME_RATE, 30),
    streamBitrate: parseKbps(process.env.STREAM_BITRATE, 4000),
    // Limit the encoder's short-term bitrate reservoir. At 1080p, a large
    // reservoir lets forced H.264 IDRs become hundreds of KiB and arrive as
    // a single RTP burst even though the average bitrate is reasonable.
    // Null derives a 300ms reservoir from STREAM_BITRATE in StreamManager.
    streamVbvBufferKbps: process.env.STREAMBOT_VBV_BUFFER_KBITS
      ? parseKbps(process.env.STREAMBOT_VBV_BUFFER_KBITS, null)
      : null,
    // Two seconds is a normal WebRTC GOP: quick late-join recovery without
    // forcing a large IDR on every single second of playback.
    keyframeIntervalSec: parsePositiveNumber(process.env.STREAMBOT_KEYFRAME_INTERVAL_SEC, 2),
    // Keep the source at or below the output raster. Pulling a 1440p/4K track
    // only to downscale it to 1080p wastes decoder bandwidth and GPU/CPU.
    sourceMaxHeight: parsePositiveInt(process.env.SBOT_SOURCE_MAX_HEIGHT, 1080),
    sourceMaxHeightExplicit: Number(process.env.SBOT_SOURCE_MAX_HEIGHT) > 0,
    // Audio bitrate used when merging separate video+audio (DASH) streams in-memory.
    streamAudioBitrate: parseKbps(process.env.STREAMBOT_AUDIO_BITRATE, 128),
    videoCodec: (process.env.VIDEO_CODEC || 'H264').trim() || 'H264',
    softwarePreset: softwarePreset || null,
    vaapiCompressionLevel,
    // Watchdog: max ms to wait for the go-live gateway handshake (STREAM_CREATE
    // + STREAM_SERVER_UPDATE) before tearing down. Selfbot tokens with
    // restricted gateway opcodes hang here forever; the library has no timeout.
    playStreamStartTimeoutMs: parsePositiveInt(process.env.STREAMBOT_PLAY_STREAM_TIMEOUT_MS, 30000),
    // Watchdog for the VOICE join itself (Streamer.joinVoice): that promise
    // only settles on VOICE_STATE_UPDATE + VOICE_SERVER_UPDATE gateway
    // events, which a restricted selfbot token may never receive — no
    // timeout in the library, and a hung join wedges the serialize lock so
    // every later $stream queues behind it forever.
    joinVoiceTimeoutMs: parsePositiveInt(process.env.SBOT_JOIN_VOICE_TIMEOUT_MS, 20000),
    // Grace period after any stream ends: the bot STAYS in the voice channel
    // this long so viewers can chain the next stream without re-joining.
    // A new stream within the window cancels the leave; an explicit $stop
    // always leaves immediately (no grace).
    streamQueueLimit: parsePositiveInt(process.env.STREAM_QUEUE_LIMIT, 100),
    streamGraceMs: parsePositiveInt(process.env.STREAM_GRACE_MS, 300000),
    // The library's "initial burst" disables BOTH A/V sync and wall-clock
    // sleeping, so a long value sends buffered frames as a packet burst. Keep
    // it disabled for smooth 30 fps pacing. The legacy env knobs remain for a
    // short operator-controlled startup experiment; AV_SYNC takes precedence.
    startBurstSec: parseNonNegativeNumber(process.env.SBOT_START_BURST_SEC, 0),
    avSyncBurstSec: parseNonNegativeNumber(process.env.SBOT_AV_SYNC_BURST_SEC, 0),
    // $join FILLER (placeholder + go-live handshake pre-warm). When enabled
    // (default), $join opens the channel AND starts a local "filler" playback
    // so (1) viewers see a clean placeholder instead of silence, and (2) the
    // go-live gateway handshake (STREAM_CREATE + STREAM_SERVER_UPDATE) is
    // pre-warmed on the voice WS — a later real `stream <url>` then swaps in
    // over the existing live connection with NO re-join and NO 10-15s gap.
    fillerOnJoin: (process.env.SBOT_FILLER_ON_JOIN != null ? String(process.env.SBOT_FILLER_ON_JOIN) : 'true').trim().toLowerCase() !== 'false',
    // Placeholder piece duration before abandonment/grace (seconds).
    // This never ends the persistent pipeline itself. 0 (= unset) derives a
    // generous default at runtime from the grace window:
    //   max(streamGraceMs / 1000 * 2, 300)   (with the 300000ms default grace
    //                                        → 600s, i.e. 10 minutes).
    // Set a positive integer to override explicitly.
    fillerDurationSec: parseNonNegativeInt(process.env.SBOT_FILLER_DURATION_SEC, 0),
    // Between-stream buffer (seconds): when a new real stream is queued while
    // another real stream is active or queued, a short filler is inserted
    // immediately before the new real piece so the transition is clean.
    // 0 (= unset) disables the buffer (streams play back-to-back).
    streamBufferSec: parseNonNegativeInt(process.env.SBOT_STREAM_BUFFER_SEC, 15),
    // Upper bound (seconds) for how long a $pause may be held. Default 900
    // (15 minutes); 0 = unlimited. $resume still works past the bound (it
    // rebuilds from the VOD held position or the LIVE head) — the bound is
    // best-effort so an abandoned pause is not treated as permanent. Reported
    // by status() as paused:true while held.
    maxPauseSec: parseNonNegativeInt(process.env.SBOT_MAX_PAUSE_SEC, 900),
    hardwareAccel,
    // Keep libx264 as the default encoder, including on GPU-equipped hosts.
    // VAAPI remains available only through an explicit encoder selection.
    videoEncoder: ['software', 'vaapi'].includes(configuredEncoder)
      ? configuredEncoder
      : 'software',
    // Hardware-frame decode needs a different filter graph from the stable
    // software-scale -> VAAPI-upload encode path. Leave it opt-in; Arc encode
    // already removes the expensive part of 1080p H.264 transcoding.
    hardwareDecode: process.env.STREAMBOT_HARDWARE_DECODE == null
      ? configuredEncoder === 'vaapi'
      : process.env.STREAMBOT_HARDWARE_DECODE.trim().toLowerCase() === 'true',
    vaapiDevice: (process.env.STREAMBOT_VAAPI_DEVICE || '/dev/dri/renderD128').trim() || '/dev/dri/renderD128',
    // Bounded NUT queue between FFmpeg and Discord. Eight MiB is roughly
    // 11-13 seconds at the default aggregate bitrate. The feeder deliberately
    // fills part of this queue before playback so it can absorb short CDN/VPN
    // stalls without allowing unbounded memory growth.
    pipelineBufferMb: parsePositiveInt(process.env.SBOT_PIPELINE_BUFFER_MB, 8),
    // Real remote sources build this much media runway before their first
    // packet is handed to Discord. The persistent Go Live connection remains
    // open while it fills. Zero disables the jitter buffer.
    jitterBufferSec: parseNonNegativeNumber(process.env.SBOT_JITTER_BUFFER_SEC, 4),
    // Re-resolve a seekable source if its video sender makes no progress after
    // playback has started. Avoids leaving a live Discord session frozen when
    // FFmpeg remains alive but the source/encoder stalls indefinitely.
    vodStallTimeoutMs: parsePositiveInt(process.env.SBOT_VOD_STALL_TIMEOUT_MS, 8000),
    ffmpegReadTimeoutMs: parsePositiveInt(process.env.SBOT_FFMPEG_READ_TIMEOUT_MS, 15000),
    ffmpegPath: (process.env.FFMPEG_PATH || '').trim() || 'ffmpeg',

    shareTvBase: normalizeBase(process.env.SHARETV_BASE),
    shareTvApiKey: (process.env.SHARETV_API_KEY || '').trim(),
    shareTvAllowHosts: parseHostList(process.env.SHARETV_ALLOW_HOSTS),
    ytdlpPath: (process.env.YTDLP_PATH || 'yt-dlp').trim() || 'yt-dlp',
    ytdlpCookiesFile: (process.env.YTDLP_COOKIES_FILE || '').trim(),
    // Format selection hint for yt-dlp (--dump-json resolution). Kept for
    // backward-compat; resolution is progressive and never downloads.
    ytdlpFormat: (process.env.YTDLP_FORMAT || 'bv*+ba/b').trim() || 'bv*+ba/b',
    ytdlpTimeoutMs: parsePositiveInt(process.env.YTDLP_TIMEOUT_MS, 20000),
    // Preferred audio-language codes for YouTube/DASH multi-audio tracks,
    // comma-separated (e.g. "en,es"). Earlier = stronger preference. Default
    // "en" (English). An empty value ("") means "no preference" — in which
    // case the original/first-listed track is chosen. This ONLY affects the
    // AUDIO track pick; video-track ordering (vcodec/height) is untouched.
    audioLang: parseLangList(process.env.SBOT_AUDIO_LANG == null ? 'en' : process.env.SBOT_AUDIO_LANG),

    webhookSecret: (process.env.WEBHOOK_SECRET || '').trim(),
    // default 8081 avoids a same-host collision with iptv-share (which runs on 8080 in its own container)
    webhookPort: parsePositiveInt(process.env.STREAMBOT_WEBHOOK_PORT, 8081),
    // default 0.0.0.0 so a separate iptv-share container can reach it across the cluster; on a single host prefer 127.0.0.1
    webhookHost: (process.env.STREAMBOT_WEBHOOK_HOST || '0.0.0.0').trim() || '0.0.0.0',
    webhookEnabled: workerId.toLowerCase() === defaultWorkerId.toLowerCase(),
    // Optional OUTBOUND alert webhook (see alerts.js): the bot account is
    // restricted and can no longer send channel messages, so success/error
    // feedback is logged locally and POSTed to a regular Discord server
    // webhook (any channel) when this is set. Errors + stream-state only.
    alertWebhookUrl: (process.env.TELEMETRY_WEBHOOK_URL || '').trim() || null
  };
}

module.exports = { loadConfig, redactToken, TAG, parseBrowserUserAgent };
