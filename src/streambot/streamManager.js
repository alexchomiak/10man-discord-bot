'use strict';
const { canJoinChannel } = require('../workerChannels');
const { presenceText } = require('./presenceMetadata');

const { ContentNickname } = require('./contentNickname');
const { ShareTvNicknameRefresh } = require('./shareTvNicknameRefresh');
const { M } = require('./messages');
const { TAG, redactToken } = require('./config');
const fs = require('fs');
const crypto = require('node:crypto');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const { setTimeout: sleep } = require('node:timers/promises');
const { PersistentTrackFeeder } = require('./persistentTrackFeeder');
// NOTE: module reference (not a destructure) so test harnesses can patch the
// exported functions (demuxGuard.ensureTrackerInstalled) and have the manager
// observe the patch.
const demuxGuard = require('./demuxGuard');
const telemetry = require('./telemetry');
const { AppDiagnostics } = require('./appDiagnostics');
const { benchmarkOptions, runStage } = require('./jellyfinBenchmark');
const { createOtlpMetrics } = require('./otlpMetrics');
const browserStream = require('./browserStream');
const { isYoutubeHlsUrl } = require('./sources');
const { createAlertSink } = require('./alerts');
const { progressOverlayFilter } = require('./progressOverlay');
const { createFillerArtwork, fillerCountdownFilter, workerDashboardUrl, createQrPreview } = require('./fillerArtwork');
const { createMusicArtwork, updateMusicQueue, startMusicQueueFrames,
  stopMusicQueueFrames, musicQueueFilter } = require('./musicArtwork');
const { musicSceneFilter } = require('./musicVisualizer');
const { uploadStreamPreview, snapshotPreview, programmeImage, programmePreviewKey } = require('./streamPreview');

function log(level, ...parts) {
  if (level === 'error') console.error(TAG, ...parts);
  else console.log(TAG, ...parts);
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

// Counts producer bytes without adding a `data` listener. A data listener can
// switch a readable into flowing mode and race the node-av demuxer, turning
// observability into packet loss.
class MeteredPassThrough extends PassThrough {
  constructor(options) {
    super(options);
    this.bytesWindow = 0;
    this.bytesTotal = 0;
  }

  _transform(chunk, encoding, callback) {
    const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
    this.bytesWindow += size;
    this.bytesTotal += size;
    callback(null, chunk);
  }

  takeByteCounts() {
    const counts = { window: this.bytesWindow, total: this.bytesTotal };
    this.bytesWindow = 0;
    return counts;
  }
}

// fluent-ffmpeg's close-race signature (lib/processor.js:489 emitEnd on the
// output Pipe's 'close'): the DESTINATION pipe closes, and 20ms later fluent
// schedules emitEnd(new Error('Output stream closed')) + kill — REGARDLESS of
// why the pipe closed. That close happens on three distinct paths:
//   * clean VOD media-EOF (ffmpeg done, stdout drained, pipe closes),
//   * a demux failure mid-stream (pipe error/close before ffmpeg exits),
//   * an explicit stop() (we destroy the output ourselves).
// So this exact string is AMBIGUOUS: it is the pipe event, not a completion
// verdict. Callers must treat the promise settle as a settle (not a
// rejection) but must NOT assume clean completion — the child's exit code
// (command.process.exitCode === 0) or the playStream drain is the clean
// signal. Any OTHER 'error' event (real ffmpeg exit failure, output-stream
// error, ECONNRESET, ...) is a genuine fault.
function isAmbiguousPipeClose(err) {
  return Boolean(err && typeof err.message === 'string' && err.message === 'Output stream closed');
}

// Deprecated alias (kept so existing import sites/tests keep working):
// the name no longer reflects the semantics — see isAmbiguousPipeClose.
const isBenignEnd = isAmbiguousPipeClose;

class StreamManager {
  constructor(client, defaultChannelId = null, config = null) {
    this.client = client;
    this.defaultChannelId = defaultChannelId;
    this.config = config || {};
    this.queueLimit = this.config.streamQueueLimit || 100;
    this.queueGapSeconds = this.config.streamBufferSec ?? 15;
    this.metricSink = this.config.metricSink || null;
    this.appDiagnostics = new AppDiagnostics(() => this._refreshDiagnostics());
    if (!this.metricSink && this.config.otelMetrics) {
      if (this.config.otelSampleInvalid) {
        log('error', 'STREAMBOT_OTEL_SAMPLE_MS must be 250, 500, or 1000; using 1000ms');
      }
      try {
        this.metricSink = createOtlpMetrics({ endpoint: this.config.otelMetricsEndpoint,
          headers: this.config.otelHeaders, workerId: this.config.workerId,
          sampleIntervalMs: this.config.otelSampleMs,
          log: message => log('error', message) });
      } catch {
        // Observability configuration must never prevent a worker logging in.
        log('error', 'OTLP metrics disabled: invalid endpoint or headers (details redacted)');
      }
    }
    // Outbound alert sink (see alerts.js): the bot account is restricted and
    // cannot send channel messages, so end-of-stream / error feedback is
    // logged locally and optionally POSTed to TELEMETRY_WEBHOOK_URL.
    // Fire-and-forget; notify() never throws. (config.alertSink — a ready-made
    // sink object with notify(event, detail) — is honored as a test seam.)
    const injected = this.config && typeof (this.config.alertSink || {}).notify === 'function' ? this.config.alertSink : null;
    if (injected) {
      this.alertSink = injected;
    } else {
      try {
        this.alertSink = createAlertSink({ url: (this.config && this.config.alertWebhookUrl) || null });
      } catch {
        this.alertSink = { notify: () => Promise.resolve() };
      }
    }
    this.session = null;
    this.progressOverlay = false;
    this.musicMode = false;
    this.deriveNicknameFromContent = false;
    this.deriveVoiceChannelStatus = false;
    this.contentAwareImagePreview = false;
    this.contentSnapshotPreview = true;
    this.previewModeController = new AbortController();
    this.contentNickname = new ContentNickname(this.client, error => log('warn', `content nickname: ${this._sanitize(error?.message || String(error))}`));
    this.contentNickname.isCurrent = piece => this.session === piece && this.voiceLink === piece.voiceLink && !piece.voiceLink?.closing && !piece.voiceLink?.paused;
    this.shareTvNicknameRefresh = new ShareTvNicknameRefresh({
      fetchPreview: (input, signal) => require('./sources').getShareTvPreview(input, this.config, signal),
      isCurrent: piece => Boolean(this.config.shareTvBase && this.config.shareTvApiKey) &&
        (this.contentAwareImagePreview || this.deriveNicknameFromContent || this.deriveVoiceChannelStatus || /^\d{17,20}$/.test(this.config.playerPresenceApplicationId || '')) && this.contentNickname.isCurrent(piece),
      onProgramme: async (piece, title, programme) => {
        piece.contentTitle = title;
        piece.programmeDescription = typeof programme?.description === 'string' ? programme.description : null;
        this.contentNickname.update(piece);
        const image = programmeImage(programme, this.config.shareTvBase);
        piece.thumbnail = image;
        this.playerPresence?.sync();
        if (!this.contentAwareImagePreview) return true;
        const key = programmePreviewKey(programme, image);
        if (!image) this._verbose('EPG preview artwork missing; using fallback snapshots');
        if (!piece.previewPipeline) return false;
        if (piece.previewProgrammeKey === key && !piece.previewImageFailed) return true;
        const uploaded = await this._updateStillPreview(piece);
        if (uploaded) piece.previewProgrammeKey = key;
        return Boolean(uploaded);
      }
    });
    this._videoModule = null;
    this._vaapiReady = null;
    // A single shared Streamer for the manager's lifetime: `new Streamer()`
    // attaches a permanent client.on('raw') listener, so per-session
    // instances leak listeners on every start(). Cleared only when the
    // streamer's voice state dies (leaveChannel/leaveVoice); a streamer that
    // still has a live voiceConnection is reused — that IS the feature.
    this._streamer = null;
    // Persistent per-channel voice state (null when not in a channel):
    // { guildId, channelId, streamer, webRtc, joinedAt, graceTimer, pipeline }.
    // Kept alive across playback ends (the grace window) so the next stream
    // can skip joinVoice entirely. `streamer.voiceConnection` truthy = the
    // voice WS is live.
    this.voiceLink = null;
    // Last voice teardown step, for worker-exit diagnostics after a crash.
    this.voiceTeardownPhase = 'idle';
    // Test seam for the grace window (node:test has no fake timers).
    this._timerFactory = null;
    this._operations = Promise.resolve();
    this._requestedMove = null;
    this._voiceMoveTarget = null;
    this._statusRateSample = null;
    this._statusRtcKbps = null;
    this._feederFactory = (streamer, videoModule) => new PersistentTrackFeeder({
      streamer, videoModule, ...this._outputQuality(),
      videoCodec: this._outputCodec(),
      diagnostics: this.config.verbose === true || !!this.metricSink || this.appDiagnostics.active,
      transportLog: message => {
        log('info', `[worker:${this.config.workerId || 'default'}] transport: ${message}`);
        this.appDiagnostics.event('transport', { message });
      }
    });
  }

  _refreshDiagnostics() {
    const link = this.voiceLink;
    const piece = link?.pipeline?.activeWriter;
    try { link?.pipeline?.feeder?.setDiagnostics?.(this.appDiagnostics.active || !!this.metricSink || this.config.verbose === true); }
    catch { /* Some native transports do not expose receiver diagnostics. */ }
    if (piece?.command && !piece.control.signal.aborted) this._startPieceTelemetry(link, piece);
  }

  _startPieceTelemetry(link, piece) {
    piece.telemetry?.stop();
    piece.telemetry = null;
    if (!this.metricSink && !this.appDiagnostics.active) return;
    try {
      const feeder = link.pipeline.feeder;
      const sampleIntervalMs = this.appDiagnostics.active ? this.appDiagnostics.capture.sampleMs : this.config.otelSampleMs;
      // Consume the existing counters exactly once and fan out observations.
      piece.output?.takeByteCounts?.();
      piece.telemetry = telemetry.createTelemetry({
        command: piece.command, sampleIntervalMs,
        getOutputBytes: () => piece.output?.takeByteCounts?.(),
        getRtcBytes: () => feeder.rtcBytesSent,
        getTrackDiagnostics: () => feeder.takeDiagnostics?.(),
        getBufferState: () => ({ producerBytes: piece.output?.readableLength || 0 }),
        getVoiceConnection: () => link.streamer.voiceConnection?.streamConnection,
        onMetrics: values => {
          try { this.metricSink?.record(values); } catch { /* external exporter unavailable */ }
          if (this.appDiagnostics.active) {
            const context = { itemId: piece.queueId, sourceKind: piece.sourceKind || null,
              positionSec: this.positionOf(piece), isLive: !!piece.isLive, isFiller: !!piece.isFiller };
            this.appDiagnostics.record(values, context, piece.command?.process?.pid);
          }
        },
        emitLog: false
      });
      piece.telemetry.start();
    } catch { /* monitoring must never interrupt playback */ }
  }

  _getStreamer(videoModule) {
    if (!this._streamer) this._streamer = new videoModule.Streamer(this.client);
    return this._streamer;
  }

  _verbose(...parts) {
    if (this.config.verbose === true) log('info', ...parts);
  }

  async _video() {
    if (this._videoModule) return this._videoModule;
    // discord-video-stream uses debug-level internally for demux/frame timing
    // logs. Override DEBUG_LEVEL here so a host-wide setting cannot make the
    // streambot noisy unless its own VERBOSE switch is enabled.
    process.env.DEBUG_LEVEL = this.config.verbose === true ? 'INFO' : 'OFF';
    this._videoModule = await import('@dank074/discord-video-stream');
    return this._videoModule;
  }

  setupStreamOptions(videoModule, startOffsetSec, durationSec, inputFormat) {
    const cfg = this.config;
    const codec = this._outputCodec();
    const bitrate = Number.isFinite(cfg.streamBitrate) ? cfg.streamBitrate : 4000;
    const width = cfg.streamWidth || 1920; // fixed session format; pad instead of changing aspect ratio
    const height = Number.isFinite(cfg.streamHeight) && cfg.streamHeight > 0 ? cfg.streamHeight : 1080;
    if (cfg.verbose) log('info', `stream options: width=${width} (padded, AR-preserving), height=${height}, codec=${codec}`);
    const opts = {
      width,
      height,
      frameRate: cfg.streamFrameRate || 30,
      videoCodec: codec,
      bitrateVideo: bitrate,
      bitrateVideoMax: Math.round(bitrate * 1.4),
      includeAudio: true,
      hardwareAcceleratedDecoding: !!cfg.hardwareDecode,
      encoder: this._encoder(videoModule),
      minimizeLatency: false,
      h26xPreset: cfg.softwarePreset || 'ultrafast'
    };
    // Input options (rendered by the library as `<options> -i <source>`).
    //   * inputFormat: a `-f <fmt>` input demuxer. The $join FILLER uses the
    //     local libavfilter source; the ONLY spelling ffmpeg's input protocol
    //     accepts is `-f lavfi -i testsrc=...` (the `lavfi://...` URI form is
    //     NOT a registered input protocol and fails with "Protocol not found").
    //   * -ss <sec>: existing seek offset (unchanged behavior).
    //   * -t <sec>: an upper bound — makes the filler SELF-TERMINATE into the
    //     existing "stream ended → grace → leave" flow.
    const inputOpts = [];
    if (inputFormat) inputOpts.push('-f', String(inputFormat));
    const offset = Number.isFinite(startOffsetSec) && startOffsetSec > 0 ? Math.round(startOffsetSec) : 0;
    if (offset > 0) inputOpts.push('-ss', String(offset));
    const dur = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : 0;
    if (dur > 0) inputOpts.push('-t', String(dur));
    if (inputOpts.length > 0) opts.customInputOptions = inputOpts;
    return opts;
  }

  // DASH/merge path: builds a self-spawned fluent-ffmpeg command that reads
  // TWO progressive inputs (best video + best audio) and writes a NUT stream
  // into a PassThrough, mirroring the library's own prepareStream output
  // configuration (see @dank074/discord-video-stream/dist/media/newApi.js:82-241).
  // Returns a shape compatible with the single path's result:
  //   { command, output, promise, controller }
  // so the rest of start() can treat both identically.
  // `controller` is a realtime-volume object identical to what the library
  // exposes (azmq + zeromq). If the zeromq loopback roundtrip can't be
  // established on this host, the controller is still returned but returns
  // false from setVolume (volume stays at 1.0) — parity with the library's
  // own behavior when azmq can't connect.
  async preparePlayback(videoModule) {
    this._outputCodec();
    try {
      await demuxGuard.ensureTrackerInstalled();
    } catch (e) {
      this._verbose(`demux tracker unavailable: ${e && e.message}`);
    }
    if (this.config.videoEncoder === 'vaapi') await this._ensureVaapiReady();
    return videoModule;
  }

  _vaapiCandidates() {
    const configured = this.config.vaapiDevice || '/dev/dri/renderD128';
    let discovered = [];
    try {
      discovered = fs.readdirSync('/dev/dri')
        .filter(name => /^renderD\d+$/.test(name))
        .sort()
        .map(name => `/dev/dri/${name}`);
    } catch { /* preflight reports the configured path below */ }
    return [...new Set([configured, ...discovered])];
  }

  _outputCodec() {
    const codec = String(this.config.videoCodec || 'H264').trim().toUpperCase();
    if (codec !== 'H264' && codec !== 'H265' && codec !== 'AV1') {
      throw new Error(`VIDEO_CODEC=${codec} is unsupported by the persistent stream; use H264, H265, or AV1`);
    }
    if (codec !== 'H264' && this.config.videoEncoder !== 'vaapi') {
      throw new Error(`VIDEO_CODEC=${codec} requires STREAMBOT_VIDEO_ENCODER=vaapi`);
    }
    return codec;
  }

  _probeVaapiDevice(device) {
    const codec = this._outputCodec();
    const bin = this.config.ffmpegPath || 'ffmpeg';
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-vaapi_device', device,
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30',
      '-frames:v', '1', '-vf', 'format=nv12,hwupload',
      '-c:v', { H264: 'h264_vaapi', H265: 'hevc_vaapi', AV1: 'av1_vaapi' }[codec],
      ...(codec === 'H264' ? ['-profile:v', 'constrained_baseline'] : []),
      ...this._vaapiCompressionOptions(),
      '-f', 'null', '-'
    ];
    return new Promise(resolve => {
      let child;
      try { child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] }); }
      catch (error) { resolve({ ok: false, detail: error.message }); return; }
      let stderr = '';
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      child.stderr.on('data', chunk => {
        stderr = (stderr + String(chunk)).slice(-4096);
      });
      child.once('error', error => finish({ ok: false, detail: error.message }));
      child.once('close', code => finish({ ok: code === 0, detail: stderr.trim() || `ffmpeg exited ${code}` }));
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish({ ok: false, detail: 'VAAPI probe timed out after 10 seconds' });
      }, 10000);
    });
  }

  _probeVaapiInfo(device) {
    return new Promise(resolve => {
      let child;
      try {
        child = spawn('vainfo', ['--display', 'drm', '--device', device], {
          env: { ...process.env, LIBVA_DRIVER_NAME: process.env.LIBVA_DRIVER_NAME || 'iHD' },
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        resolve(`vainfo could not start: ${error.message}`);
        return;
      }
      let output = '';
      let settled = false;
      const finish = detail => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(String(detail || '').replace(/\s+/g, ' ').trim());
      };
      const collect = chunk => { output = (output + String(chunk)).slice(-4096); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('error', error => finish(`vainfo failed to start: ${error.message}`));
      child.once('close', code => finish(`vainfo exit ${code}: ${output}`));
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish('vainfo timed out after 10 seconds');
      }, 10000);
    });
  }

  async _ensureVaapiReady() {
    if (this._vaapiReady) return this._vaapiReady;
    this._vaapiReady = (async () => {
      const failures = [];
      for (const device of this._vaapiCandidates()) {
        const result = await this._probeVaapiDevice(device);
        if (result.ok) {
          this.config.vaapiDevice = device;
          log('info', `VAAPI ready: ${{ H264: 'h264_vaapi', H265: 'hevc_vaapi', AV1: 'av1_vaapi' }[this._outputCodec()]} on ${device}` +
            (this.config.vaapiCompressionLevel != null ? ` compression_level=${this.config.vaapiCompressionLevel}` : ''));
          return device;
        }
        failures.push(`${device}: ${String(result.detail || 'initialization failed').replace(/\s+/g, ' ').trim()}`);
      }
      if (failures.length) {
        failures.push(`diagnostic: ${await this._probeVaapiInfo(this._vaapiCandidates()[0])}`);
      }
      this._vaapiReady = null;
      throw new Error(`VAAPI ${{ H264: 'H.264', H265: 'H.265', AV1: 'AV1' }[this._outputCodec()]} initialization failed for every render device. ${failures.join(' | ')}`);
    })();
    return this._vaapiReady;
  }

  _vaapiCompressionOptions() {
    const level = this.config.vaapiCompressionLevel;
    return Number.isSafeInteger(level) && level >= 0 ? ['-compression_level:v', String(level)] : [];
  }

  _encoder(videoModule, inputOnVaapi = false, cfg = this.config) {
    const keyframeFrames = Math.max(1, Math.round(
      (cfg.streamFrameRate || 30) * (cfg.keyframeIntervalSec || 2)
    ));
    if (cfg.videoEncoder === 'vaapi') {
      const device = cfg.vaapiDevice || '/dev/dri/renderD128';
      // The library's generic VAAPI preset leaves profile, GOP and IDR
      // behavior to the driver. Arc can consequently emit a valid H.264
      // stream that late-joining Discord viewers cannot initialize. Keep the
      // hardware upload path, but constrain H.264 to a WebRTC-safe stream
      // with decoder headers on every one-second IDR boundary.
      const h264 = (bitrate, bitrateMax) => ({
        name: 'h264_vaapi',
        // Hardware-decoded frames already live on the VAAPI device. Avoid
        // downloading and uploading them between decode, scale and encode.
        outFilters: inputOnVaapi ? [] : ['format=nv12', 'hwupload'],
        globalOptions: ['-vaapi_device', device],
        options: [
          '-profile:v', 'constrained_baseline',
          '-level:v', '4.1',
          '-g', String(keyframeFrames),
          '-keyint_min', String(keyframeFrames),
          '-idr_interval', '0',
          '-bf', '0',
          '-b:v', `${Math.round(bitrate)}k`,
          '-maxrate:v', `${Math.round(bitrateMax)}k`,
          ...this._vaapiCompressionOptions()
        ]
      });
      if (this._outputCodec() !== 'H264') {
        const codec = this._outputCodec();
        return (bitrate, bitrateMax) => ({
          [codec]: {
            name: codec === 'H265' ? 'hevc_vaapi' : 'av1_vaapi',
            outFilters: inputOnVaapi ? [] : ['format=nv12', 'hwupload'],
            globalOptions: ['-vaapi_device', device],
            options: [
              ...(codec === 'H265' ? ['-profile:v', 'main'] : []),
              '-g', String(keyframeFrames),
              '-bf', '0',
              '-b:v', `${Math.round(bitrate)}k`,
              '-maxrate:v', `${Math.round(bitrateMax)}k`,
              ...this._vaapiCompressionOptions()
            ]
          }
        });
      }
      return (bitrate, bitrateMax) => ({ H264: h264(bitrate, bitrateMax) });
    }
    return videoModule.Encoders?.software?.({ x264: { preset: cfg.softwarePreset || 'superfast', tune: 'film' } }) || null;
  }

  _baseScaleFilter(useVaapiFrames, height, width = this.config.streamWidth || 1920) {
    return useVaapiFrames
      ? `scale_vaapi=w=${width}:h=${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:format=nv12,` +
        `pad_vaapi=w=${width}:h=${height}:x=(ow-iw)/2:y=(oh-ih)/2`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  }

  _buildDashMerge(videoModule, videoUrl, audioUrl, startOffsetSec, singleOptions = null, piece = null) {
    const musicMode = piece?.musicMode === true;
    const quality = piece?.outputQuality || this._outputQuality(musicMode);
    const cfg = musicMode ? { ...this.config, streamWidth: quality.width, streamHeight: quality.height,
      streamFrameRate: quality.frameRate, streamBitrate: quality.bitrateKbps } : this.config;
    const ff = require('fluent-ffmpeg');

    const codec = this._outputCodec();
    const bitrate = Number.isFinite(cfg.streamBitrate) && cfg.streamBitrate > 0 ? Math.round(cfg.streamBitrate) : 4000;
    const bitrateMax = Math.round(bitrate * 1.4);
    // A small VBV reservoir smooths the encoded wire rate. With the previous
    // two-second reservoir, complex 1080p IDRs reached ~300 KiB and were
    // fragmented into roughly 200 RTP packets at once. A 300ms reservoir
    // kept the same sample below 100 KiB without reducing average bitrate.
    const vbvBufferKbps = Number.isFinite(cfg.streamVbvBufferKbps) && cfg.streamVbvBufferKbps > 0
      ? Math.round(cfg.streamVbvBufferKbps)
      : Math.max(500, Math.round(bitrate * 0.3));
    const keyframeIntervalSec = Number.isFinite(cfg.keyframeIntervalSec) && cfg.keyframeIntervalSec > 0
      ? cfg.keyframeIntervalSec
      : 2;
    const height = Number.isFinite(cfg.streamHeight) && cfg.streamHeight > 0 ? Math.round(cfg.streamHeight) : 1080;
    const fps = Number.isFinite(cfg.streamFrameRate) && cfg.streamFrameRate > 0 ? Math.round(cfg.streamFrameRate) : 30;
    const audioKbps = Number.isFinite(cfg.streamAudioBitrate) && cfg.streamAudioBitrate > 0 ? Math.round(cfg.streamAudioBitrate) : 128;

    const producerBufferBytes = Math.max(1, Math.round((cfg.pipelineBufferMb || 8) * 1024 * 1024));
    const output = new MeteredPassThrough({ highWaterMark: producerBufferBytes });
    const offset = Number.isFinite(startOffsetSec) && startOffsetSec > 0 ? Math.round(startOffsetSec) : 0;
    // Chromium's MediaRecorder produces VP8 WebM. VAAPI VP8 decode support
    // varies by device; software-decode this browser input and still use the
    // selected VAAPI output encoder through its upload filter.
    const useVaapiFrames = !musicMode && cfg.videoEncoder === 'vaapi' && cfg.hardwareDecode === true &&
      piece?.inputFormat !== 'lavfi' && !piece?.browserPageUrl;
    const showProgress = !musicMode && this.progressOverlay && !piece?.isLive && !piece?.isFiller &&
      Number.isFinite(piece?.totalDurationSec) && piece.totalDurationSec > 0;
    const artworkFiller = piece?.isFiller && !!piece?.fillerArtwork;

    const configureInput = (command, url, { localRealtime = false } = {}) => {
      if (localRealtime) {
        // Infinite lavfi sources have no clock of their own.
        command.inputOptions(['-re']);
        return;
      }
      if (!isHttpUrl(url)) return;
      if (isYoutubeHlsUrl(url)) {
        // YouTube's AAC segments use extensionless URLs. FFmpeg 7.1 otherwise
        // rejects the valid AAC stream because its format and URL don't match.
        command.inputOptions(['-extension_picky', '0']);
      }
      const timeoutUs = Math.max(1000, Math.round((cfg.ffmpegReadTimeoutMs || 15000) * 1000));
      command.inputOptions([
        // TimedTrack clocks outgoing Discord packets. A VOD input must also
        // stay near realtime: otherwise FFmpeg can decode separate YouTube
        // video/audio inputs far ahead while the sender applies backpressure,
        // retaining gigabytes of frames before the 8 MiB output pipe.
        '-thread_queue_size', piece?.isLive ? '2048' : '256',
        '-rw_timeout', String(timeoutUs),
        '-user_agent', 'Mozilla/5.0'
      ]);
      if (!piece?.isLive && !piece?.benchmark) {
        const burstSec = Math.max(4, Math.ceil(Number(cfg.jitterBufferSec) || 4));
        // Leave headroom to refill after transient network/encoder stalls.
        // The bounded input queue and output pipe prevent unlimited prefetch.
        command.inputOptions(['-readrate', musicMode ? '1.0' : '1.15',
          '-readrate_initial_burst', String(burstSec)]);
      }
      if (!/m3u8?/i.test(url)) {
        // VOD must finish at clean EOF. Live HTTP proxies can rotate or close
        // an otherwise healthy response at EOF, so reconnect those pieces in
        // place without recreating the persistent Discord Go Live session.
        const reconnect = ['-reconnect', '1', '-reconnect_streamed', '1'];
        if (piece?.isLive) {
          // ShareTV's continuous proxy can end a response, fail a connection,
          // or briefly return 5xx while its upstream rotates. Reopen the same
          // live input inside FFmpeg so the encoded tracks and Go Live session
          // keep their clocks. Give transient errors a bounded retry window;
          // 403 is deliberately excluded so an expired signed URL can be
          // resolved afresh by the outer live-recovery path.
          reconnect.push('-reconnect_at_eof', '1',
            '-reconnect_on_network_error', '1',
            '-reconnect_on_http_error', '429,5xx',
            '-reconnect_delay_max', '5',
            '-reconnect_delay_total_max', '8');
        } else reconnect.push('-reconnect_delay_max', '5');
        command.inputOptions(reconnect);
      }
    };

    // Primary input (video) with its own -ss when an offset is set.
    const command = ff(musicMode ? `color=c=0x17232d:s=${cfg.streamWidth || 1920}x${height}:r=${fps}` : videoUrl);
    if (musicMode) command.inputOptions(['-f', 'lavfi', '-re']);
    else if (singleOptions?.customInputOptions?.length) command.inputOptions(singleOptions.customInputOptions);
    else if (offset > 0) command.inputOptions(['-ss', String(offset)]);
    if (useVaapiFrames) {
      const device = cfg.vaapiDevice || '/dev/dri/renderD128';
      command.inputOptions([
        '-hwaccel', 'vaapi',
        '-hwaccel_device', device,
        '-hwaccel_output_format', 'vaapi'
      ]);
    }
    if (!musicMode) configureInput(command, videoUrl, { localRealtime: piece?.inputFormat === 'lavfi' });
    // A second input is needed for split DASH audio and for the synthetic
    // video-only filler. Do not attach a realtime anullsrc to ordinary
    // combined A/V media: FFmpeg can decode that VOD far ahead of the paced
    // synthetic track and retain every encoded video packet in its muxer,
    // growing native RSS without bound (observed at >17 GiB in 26 seconds).
    // HTML5 captureStream() can expose video before the player exposes an
    // audio track (or the source may genuinely be silent). The persistent
    // Discord feeder requires both normalized tracks, so provide a paced
    // silent track for browser captures without audio.
    const needsSilentAudio = !audioUrl && (piece?.inputFormat === 'lavfi' || piece?.browserCapture?.hasAudio === false);
    const musicAudioUrl = musicMode && !piece?.isFiller ? (audioUrl || videoUrl) : null;
    if (audioUrl || needsSilentAudio || musicMode) {
      command.input(musicAudioUrl || audioUrl || 'anullsrc=channel_layout=stereo:sample_rate=48000');
      if (needsSilentAudio || musicMode && piece?.isFiller) command.inputOptions(['-f', 'lavfi']);
      if (musicAudioUrl && offset > 0) command.inputOptions(['-ss', String(offset)]);
      else if (audioUrl && offset > 0) command.inputOptions(['-ss', String(offset)]);
      configureInput(command, musicAudioUrl || audioUrl, { localRealtime: needsSilentAudio });
    }
    if (musicMode && piece?.musicArtwork) {
      command.input(piece.musicArtwork.queueStream)
        .inputOptions(['-f', 'image2pipe', '-c:v', 'png', '-framerate', '10',
          '-probesize', '32768', '-analyzeduration', '0', '-thread_queue_size', '2']);
      startMusicQueueFrames(piece.musicArtwork);
    }

    // fluent-ffmpeg's old `ffmpeg -formats` parser does not understand the
    // extra device flag in modern output (`D d lavfi ...`). It consequently
    // rejects a valid lavfi input during its preflight. Teach this command's
    // capability view about lavfi while preserving every other codec/format
    // check. No dependency patching or global monkey-patch is needed.
    if ((!audioUrl || piece?.inputFormat === 'lavfi' || musicMode) && typeof command.availableFormats === 'function') {
      const availableFormats = command.availableFormats.bind(command);
      command.availableFormats = (callback) => availableFormats((error, formats) => {
        if (!error && formats && !formats.lavfi) {
          formats.lavfi = { description: 'Libavfilter virtual input device', canDemux: true, canMux: false };
        }
        callback(error, formats);
      });
    }

    // Output config mirrors newApi.js:111-145 (single-input case) adapted to
    // the 2-input map (0:v:0 from video, 1:a:0? from audio, tolerant of a
    // missing audio stream on odd formats).
    const deinterlaceFilter = piece?.isLive
      ? (useVaapiFrames
          ? 'deinterlace_vaapi=mode=motion_adaptive:rate=frame:auto=1,'
          : 'bwdif=mode=send_frame:parity=auto:deint=interlaced,')
      : '';
    const baseVideoFilter = deinterlaceFilter + this._baseScaleFilter(useVaapiFrames, height, cfg.streamWidth);
    // A GPU-to-CPU transfer is needed only while a finite VOD overlay is
    // visible. With the preference off, retain the original all-VAAPI path.
    const videoFilter = musicMode && piece?.musicArtwork
      ? `[0:v]${baseVideoFilter}[canvas];` +
        musicSceneFilter(piece.musicArtwork, { width: cfg.streamWidth || 1920, height, fps,
          durationSec: piece.totalDurationSec, offsetSec: offset, isLive: piece.isLive, standby: piece.isFiller }) +
        musicQueueFilter({ width: cfg.streamWidth || 1920, height, chaptered: piece.musicArtwork.chaptered }) +
        (cfg.videoEncoder === 'vaapi' ? ',format=nv12,hwupload' : '') + '[v]'
      : showProgress
      ? progressOverlayFilter({
          baseFilter: baseVideoFilter + (useVaapiFrames ? ',hwdownload,format=nv12' : ''),
          durationSec: piece.totalDurationSec, offsetSec: offset
        })
      : artworkFiller
        ? `${baseVideoFilter}[base];movie=${piece.fillerArtwork.file}[art];` +
          `[base][art]overlay=0:0:eof_action=repeat` +
          (piece.upNext ? `,${fillerCountdownFilter(piece.durationSec, cfg.streamWidth || 1920, height)}` : '')
        : baseVideoFilter;
    command.output(output).outputFormat('nut');
    if (musicMode && piece?.musicArtwork) command.addOutputOption('-filter_complex_threads', '2').complexFilter(videoFilter, 'v');
    else command.addOutputOption('-map 0:v:0').videoFilter(videoFilter);
    const benchmarkVideoOnly = piece?.benchmark?.stage === 'video-encode';
    if (benchmarkVideoOnly) command.noAudio();
    else command.addOutputOption((audioUrl || needsSilentAudio || musicMode) ? '-map 1:a:0' : `-map 0:a:${piece?.benchmark?.audioIndex ?? 0}${piece?.benchmark?.audioRequired ? '' : '?'}`);
    command
      .fpsOutput(fps)
      .addOutputOption([
        '-fps_mode', 'cfr', '-b:v', `${bitrate}k`, '-maxrate:v', `${bitrateMax}k`,
        '-bufsize:v', `${vbvBufferKbps}k`, '-bf', '0',
        // h264_vaapi accepts VAAPI hardware frames. Requesting the software
        // yuv420p output format conflicts with the hwupload/VAAPI filter path.
        ...(cfg.videoEncoder === 'vaapi' ? [] : ['-pix_fmt', 'yuv420p'])
      ]);

    // Finite VOD tracks must drain to their own EOF. FFmpeg 7.1's -shortest
    // synchronization can stall split paced inputs while FFmpeg memory grows
    // upstream of this output pipe. Pair padding/shortest only on the
    // existing live/filler path; endless apad would otherwise prevent VOD EOF.
    const padAudio = !!(piece?.isLive || piece?.isFiller || piece?.inputFormat === 'lavfi');
    if (padAudio || musicMode && !piece?.isFiller && !piece?.isLive) {
      command.addOutputOption('-shortest');
      if (musicMode) command.addOutputOption('-shortest_buf_duration', '1');
    }
    if (musicMode && piece?.isFiller) command.addOutputOption('-t', String(Math.round(piece.durationSec || 300)));
    command.addOutputOption('-force_key_frames', `expr:gte(t,n_forced*${keyframeIntervalSec})`);

    // An H.265/AV1 sender must never receive H.264 packets through a silent codec
    // fallback. H.264 retains the legacy software fallback.
    let encoderSettings = null;
    try {
      const encoder = this._encoder(videoModule, useVaapiFrames && !showProgress, cfg);
      if (encoder) {
        if (typeof encoder === 'function') {
          const byCodec = encoder(bitrate, bitrateMax) || {};
          encoderSettings = byCodec[codec] || null;
        }
      }
    } catch (error) {
      if (codec !== 'H264') throw error;
    }
    if (codec !== 'H264' && !encoderSettings) {
      throw new Error(`${codec} VAAPI encoder settings are unavailable; refusing to send H.264 as ${codec}`);
    }
    if (encoderSettings) {
      command.videoCodec(encoderSettings.name);
      if (!musicMode) command.videoFilter(encoderSettings.outFilters ?? []);
      command
        .outputOptions(encoderSettings.options)
        .outputOptions(encoderSettings.globalOptions ?? []);
    } else {
      command
        .videoCodec('libx264')
        .outputOptions('-preset', cfg.softwarePreset || 'ultrafast')
        .outputOptions('-pix_fmt', 'yuv420p')
        .outputOptions('-bf', '0');
      if (cfg.verbose) log('info', `media pipeline: libx264/${cfg.softwarePreset || 'ultrafast'} fallback used (Encoders module unavailable)`);
    }

    if (cfg.verbose) {
      log('info', `media pipeline: input=${piece?.isLive ? 'live' : (piece?.isFiller ? 'filler' : 'vod')} ` +
        `output=${cfg.streamWidth || 1920}x${height}@${fps} encoder=${encoderSettings?.name || 'libx264'} ` +
        `rate=${bitrate}k/${bitrateMax}k vbv=${vbvBufferKbps}k gop=${keyframeIntervalSec}s ` +
        `buffer=${cfg.pipelineBufferMb || 8}MiB`);
    }

    // Audio: libopus 48k stereo @streamAudioBitrate k (mirrors newApi.js:147-161).
    if (!benchmarkVideoOnly) command
      .audioChannels(2)
      .audioFrequency(48000)
      .audioCodec('libopus')
      .audioBitrate(`${audioKbps}k`)
      .addOutputOption('-lfe_mix_level', '1');
    if (piece?.benchmark) command.addOutputOption('-t', String(piece.benchmark.durationSec));

    // Audio filters: start at 1.0 volume (matches the library's
    // volume@internal_lib=1.0 baseline) and hang the azmq broker endpoint off
    // it so realtime setVolume() can drive the level without a restart.
    //
    // Pre-flight: try to bind the chosen endpoint with a zeromq Reply socket
    // (the broker's role, which ffmpeg's azmq filter takes over at runtime).
    // Only if that bind succeeds do we attach the azmq filter — if the host
    // can't bind the random 127.x IP (e.g. macOS quirks), the azmq filter
    // will fail ffmpeg the moment it initialises and the whole stream breaks.
    // Pre-check keeps the stream alive; volume control is just unavailable.
    const r = (lo, hi) => Math.floor(Math.random() * (hi - lo + 1)) + lo;
    const candidateEndpoints = [
      `tcp://127.${r(0, 255)}.${r(0, 255)}.${r(2, 254)}:42069`,
      `tcp://127.0.0.1:42069`
    ];
    const tryBind = (zmq, endpoint) => {
      try {
        const s = new zmq.Reply();
        s.bindSync(endpoint);
        s.closeSync();
        return true;
      } catch { return false; }
    };
    let bindableEndpoint = null;
    let zmqNamespace = null;
    try {
      const dyn = !benchmarkVideoOnly && require('zeromq');
      zmqNamespace = dyn;
      for (const ep of candidateEndpoints) {
        if (dyn && tryBind(dyn, ep)) { bindableEndpoint = ep; break; }
      }
    } catch { /* zeromq not loadable — volume control will be off */ }

    // Music is sent over the voice connection. Its speaking flag is cleared
    // as soon as the track drains, so allow the final Opus packets to reach
    // Discord before that flag changes. Keep this tail finite: the existing
    // -shortest output still ends and advances the queue normally.
    const musicVoiceTail = musicMode && !piece?.isFiller && !piece?.isLive;
    if (!benchmarkVideoOnly) command.audioFilters(`volume@internal_lib=1.0${padAudio ? ',apad' : musicVoiceTail ? ',apad=pad_dur=2.5' : ''}`);
    if (bindableEndpoint && !benchmarkVideoOnly) {
      command.audioFilters(`azmq=b=${bindableEndpoint.replaceAll(':', '\\\\:')}`);
    } else {
      this._verbose('dash merge: azmq filter skipped (no bindable loopback endpoint); volume fixed at 1.0');
    }

    // Wire the zeromq request client. Lazy require — keeps the file from
    // hard-failing if the dep isn't there.
    let zmqClientPromise = null;
    if (bindableEndpoint && zmqNamespace) {
      try {
        zmqClientPromise = new Promise((resolve) => {
          const client = new zmqNamespace.Request({ sendTimeout: 5000, receiveTimeout: 5000 });
          client.connect(bindableEndpoint);
          resolve(client);
        });
      } catch (e) {
        this._verbose(`dash merge: volume control disabled (zeromq failed: ${e && e.message})`);
      }
    }

    // Promise resolves on ffmpeg end, rejects on error. Mirrors newApi.js:168-185,
    // except the ambiguous fluent-ffmpeg close-race string (see
    // isAmbiguousPipeClose) is resolved rather than rejected — the pipe-close
    // event can be clean EOF, a demux failure, or a stop, and none of those
    // should crash the awaiter as an unhandled rejection.
    // Fluent deletes ffmpegProc before emitting its final error/end event.
    // Retain the child so recovery can report the actual exit status.
    command.on('start', () => { command.process = command.ffmpegProc; });
    let diagnosticTail = '';
    command.on('stderr', line => {
      const detail = this._ffmpegErrorDetail(null, line,
        { video: musicMode ? null : videoUrl, audio: musicAudioUrl || audioUrl });
      if (detail) diagnosticTail = (diagnosticTail + '\n' + detail).slice(-4096);
    });
    command.getFailureDetail = error => this._ffmpegErrorDetail(error, diagnosticTail);
    const promise = new Promise((resolve, reject) => {
      command.on('error', (err, stdout, stderr) => {
        err.ffmpegDetail = this._ffmpegErrorDetail(err, stderr || diagnosticTail, { video: musicMode ? null : videoUrl, audio: musicAudioUrl || audioUrl });
        if (isAmbiguousPipeClose(err)) {
          resolve();
          return;
        }
        reject(err);
      });
      command.on('end', () => resolve());
    });
    promise.catch(() => { /* caller owns error reporting */ });
    const closeVolume = () => { void zmqClientPromise?.then(client => client.close()).catch(() => {}); };
    promise.then(closeVolume, closeVolume);

    command.run();

    const controller = {
      _volume: 1.0,
      get volume() { return this._volume; },
      async setVolume(newVolume) {
        if (typeof newVolume !== 'number' || Number.isNaN(newVolume) || newVolume < 0) return false;
        if (!zmqClientPromise) return false;
        try {
          const client = await zmqClientPromise;
          if (!client) return false;
          await client.send(`volume@internal_lib volume ${newVolume}`);
          const [res] = await client.receive();
          if (res.toString('utf-8').split(' ')[0] !== '0') return false;
          this._volume = newVolume;
          return true;
        } catch (e) {
          this._verbose(`setVolume(${newVolume}) failed: ${e && e.message}`);
          return false;
        }
      }
    };

    return { command, output, promise, controller, waitForExit: () => promise.catch(() => {}) };
  }

  _sanitize(text) {
    return redactToken(String(text || ''), this.client?.token);
  }

  _ffmpegErrorDetail(error, stderr, inputs = {}) {
    // Preserve the input failure rather than only fluent-ffmpeg's final line.
    // Never retain signed URLs or request headers in logs or alerts.
    const scrub = value => {
      let text = String(value || '');
      for (const [name, url] of Object.entries(inputs)) {
        if (isHttpUrl(url)) text = text.replaceAll(url, `[${name} input URL]`);
      }
      return this._sanitize(text)
        .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
        .replace(/^.*(?:cookie|authorization|proxy-authorization)\s*:.*$/gim, '[REDACTED HEADER]');
    };
    const lines = scrub(stderr).split(/[\r\n]+/)
      .filter(line => /error|failed|invalid|forbidden|denied|HTTP|opening|input #|server returned|timed out|timeout|connection|TLS|SSL/i.test(line));
    return [scrub(error?.message), ...lines].join(' ').replace(/[\r\n\t]+/g, ' ').slice(-2048);
  }

  // Genuine-error feedback: in addition to the existing log('error', …) line,
  // forward a sanitized (token-redacted) one-liner to the alert webhook.
  // Fire-and-forget — the sink must never throw or block the caller.
  _notifyError(detail) {
    const sanitized = this._sanitize(detail);
    try {
      void this.alertSink.notify('stream-error', sanitized).catch(() => {});
    } catch { /* the sink never throws (alerts.js guarantees this) */ }
  }

  _validInput(value) {
    const s = String(value || '').trim();
    if (!s) return false;
    if (/^https?:\/\//i.test(s)) return true;
    try {
      return fs.statSync(s).isFile();
    } catch {
      return false;
    }
  }

  // Burst seconds (readrateInitialBurst) for playStream, or 0 to disable.
  // The library sets both streams to noSleep while this is active, so buffered
  // frames are sent as fast as possible instead of at 30 fps. The production
  // default is zero; nonzero values are retained only as an explicit tuning
  // knob for short startup experiments.
  _startBurstSec() {
    const cfg = this.config;
    if (cfg) {
      const av = Number(cfg.avSyncBurstSec);
      if (Number.isFinite(av) && av >= 0) return Math.round(av);
      const sb = Number(cfg.startBurstSec);
      if (Number.isFinite(sb) && sb >= 0) return Math.round(sb);
    }
    return 0;
  }

  // Serialized (FIFO) operation queue. Safety argument: `this._operations`
  // is ALWAYS a settled promise — every task's result (resolve OR reject) is
  // chained into `.catch(() => {})` before any later task attaches, so no
  // task can strand the lock with a rejection, and the queue itself can never
  // be left pending. The ONLY way the queue could stay wedged is a task
  // promise that never settles (a hung await). That class is now eliminated
  // at the source: every gateway-dependent await on the join path
  // (joinVoice, _leaveVoiceLink) is bounded by _raceWithTimeout inside
  // _ensureVoiceLink, so every start()/ensureChannel() path settles. Any
  // unbounded await added to a serialized task MUST get a timeout, or the
  // serialize lock wedges and every later $stream queues behind it forever.
  _serialize(fn) {
    const operation = this._operations.then(fn);
    this._operations = operation.catch(() => {});
    return operation;
  }

  _voiceJoinTimeoutMs() {
    const ms = Number(this.config.joinVoiceTimeoutMs);
    return Number.isFinite(ms) && ms > 0 ? ms : 20000;
  }

  // Promise.race against a timeout that REJECTS. Both reactions are attached
  // synchronously (same microtask as the call), so a promise that hangs past
  // the timeout can never later produce an unhandledRejection, and the timer
  // is cleared on either settle so no timers leak.
  _raceWithTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      // NOTE: this timeout is the SOLE thing that may keep the event loop
      // alive (e.g. a hung gateway await with no other work pending), so it
      // must NOT be unref'd — unref'd timers can let the process exit before
      // the timeout ever fires. It is always cleared on either settle.
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error(message)), ms);
      Promise.resolve(promise).then(
        value => finish(resolve, value),
        error => finish(reject, error)
      );
    });
  }

  getVoiceLink(guildId, channelId) {
    const link = this.voiceLink;
    return link?.guildId === guildId && link.channelId === channelId ? link : null;
  }

  _sendGuildVoiceClear(streamer, guildId) {
    if (!guildId || typeof streamer?.sendOpcode !== 'function') return;
    try {
      streamer.sendOpcode(4, { guild_id: guildId, channel_id: null,
        self_mute: false, self_deaf: true, self_video: false });
    } catch (error) {
      log('warn', `voice: guild-scoped clear failed: ${error?.message || error}`);
    }
  }

  _selfVoiceState(guildId) {
    const userId = this.client.user?.id;
    return this.client.guilds?.cache?.get(guildId)?.voiceStates?.cache?.get(userId) ||
      this.client.voiceStates?.cache?.get(userId) || null;
  }

  _waitForVoiceLeave(guildId, timeoutMs) {
    const state = this._selfVoiceState(guildId);
    if (state && !state.channelId) return Promise.resolve(true);
    if (typeof this.client.on !== 'function') return Promise.resolve(false);
    return new Promise(resolve => {
      let timer;
      const finish = left => {
        clearTimeout(timer);
        this.client.off?.('raw', onRaw);
        resolve(left);
      };
      const onRaw = packet => {
        if (packet?.t === 'VOICE_STATE_UPDATE' && packet.d?.guild_id === guildId &&
            packet.d?.user_id === this.client.user?.id && !packet.d.channel_id) finish(true);
      };
      this.client.on('raw', onRaw);
      timer = setTimeout(() => {
        const latest = this._selfVoiceState(guildId);
        finish(Boolean(latest && !latest.channelId));
      }, timeoutMs);
      // The gateway event can arrive between the first cache check and the
      // listener registration. Recheck after subscribing to close that gap.
      const latest = this._selfVoiceState(guildId);
      if (latest && !latest.channelId) finish(true);
    });
  }

  async _confirmVoiceLeave(link) {
    // Minimal test clients cannot observe an ACK. Real clients must either
    // report a cleared cache entry or send a self VOICE_STATE_UPDATE.
    if (typeof this.client.on !== 'function') return true;
    const initialState = this._selfVoiceState(link.guildId);
    if (initialState && !initialState.channelId) return true;
    const timeoutMs = Number(this.config.voiceLeaveAckTimeoutMs) > 0
      ? Number(this.config.voiceLeaveAckTimeoutMs) : 1200;
    if (await this._waitForVoiceLeave(link.guildId, timeoutMs)) return true;
    log('warn', `voice: leave not confirmed for guild=${link.guildId}; retrying guild-scoped clear`);
    this._sendGuildVoiceClear(link.streamer, link.guildId);
    if (await this._waitForVoiceLeave(link.guildId, timeoutMs)) return true;
    const state = this._selfVoiceState(link.guildId);
    if (state?.channelId && typeof state.disconnect === 'function') {
      try {
        await this._raceWithTimeout(Promise.resolve(state.disconnect()), timeoutMs,
          `voice REST disconnect timed out after ${timeoutMs}ms`);
      } catch (error) {
        log('error', `voice: REST disconnect failed: ${error.message}`);
      }
      if (await this._waitForVoiceLeave(link.guildId, timeoutMs)) return true;
    }
    log('error', `voice: stop could not confirm Discord disconnect for guild=${link.guildId} channel=${link.channelId}`);
    return false;
  }

  _clearGraceTimer(link) {
    if (!link?.graceTimer) return;
    if (typeof link.graceTimer.clear === 'function') link.graceTimer.clear();
    else clearTimeout(link.graceTimer);
    link.graceTimer = null;
  }

  _graceMs() {
    const ms = Number(this.config.streamGraceMs);
    return Number.isFinite(ms) && ms > 0 ? ms : 300000;
  }

  _cleanupTimeoutMs() {
    const ms = Number(this.config.streamCleanupTimeoutMs);
    return Number.isFinite(ms) && ms > 0 ? ms : 5000;
  }

  _startGraceTimer(link, reason) {
    this._clearGraceTimer(link);
    const fire = () => this._serialize(async () => {
      if (this.voiceLink !== link || link.pipeline?.activeWriter || link.pipeline?.enqueue.length) return;
      try { void this.alertSink.notify('grace-left', M.STREAM_GRACE_LEFT).catch(() => {}); } catch {}
      await this._leaveVoiceLink(link);
    }).catch(error => log('error', `voice: grace leave failed: ${this._sanitize(error?.message || error)}`));
    const timer = this._timerFactory ? this._timerFactory(this._graceMs()) : setTimeout(fire, this._graceMs());
    if (this._timerFactory) timer?.then(fire);
    timer?.unref?.();
    link.graceTimer = timer;
    log('info', `content ended (${reason}); persistent stream held for ${this._graceMs()}ms`);
  }

  async _ensureVoiceLink(guildId, channelId, videoModule) {
    const joinTimeoutMs = this._voiceJoinTimeoutMs();
    const existing = this.getVoiceLink(guildId, channelId);
    if (existing?.streamer.voiceConnection && !existing.closing) {
      this._verbose(`voice: join enter guild=${guildId} channel=${channelId} reused=true`);
      this._clearGraceTimer(existing);
      return { ok: true, voiceLink: existing, reused: true };
    }
    if (this.voiceLink) {
      this._verbose(`voice: join enter guild=${guildId} channel=${channelId} reused=false leaving prior link`);
      const prior = this.voiceLink;
      try {
        // joinVoice/_leaveVoiceLink can hang waiting on gateway voice
        // events; bound both so a stuck teardown cannot wedge _serialize.
        await this._raceWithTimeout(
          this._leaveVoiceLink(prior),
          joinTimeoutMs,
          `leaveVoiceLink timed out after ${joinTimeoutMs}ms`
        );
      } catch (error) {
        // Forced bookkeeping reset: mark the old link closing so it is
        // neither reused nor re-torn-down, and drop it from state so the
        // failed close cannot wedge the join. The stray close keeps running
        // in the background harmlessly (idempotent on the real streamer).
        log('error', `voice: ${error.message} — force-resetting stale voiceLink bookkeeping to continue join`);
        prior.closing = prior.closing || Promise.resolve();
        if (this.voiceLink === prior) this.voiceLink = null;
      }
      this._verbose('voice: prior link left (or force-reset)');
    } else {
      this._verbose(`voice: join enter guild=${guildId} channel=${channelId} reused=false no prior link`);
    }
    const streamer = this._getStreamer(videoModule);
    // FORCE-CLEAR a stale server-side voice session before the fresh join.
    // A prior container instance that died mid-voice leaves Discord believing
    // this selfbot user is still in a voice channel; in that state the
    // re-sent JOIN voice-state is a server no-op, so VOICE_STATE_UPDATE /
    // VOICE_SERVER_UPDATE never arrive and joinVoice hangs. Clear the old
    // library connection and send a guild-scoped null-channel gateway state
    // before joining. These gateway operations are ordered on one WebSocket.
    try {
      streamer.leaveVoice();
      this._verbose(`voice: sent null-channel voice-state clear before fresh join guild=${guildId} channel=${channelId}`);
    } catch (clearError) {
      log('warn', `voice: pre-join clear send failed (continuing): ${clearError && clearError.message}`);
    }
    // discord-video-stream sends guild_id:null when leaving voice. Discord's
    // guild voice-state opcode needs the actual guild id; otherwise a drag to
    // another channel can leave the account there and make the subsequent
    // joinVoice(newChannel) a no-op with no VOICE_SERVER_UPDATE. Send the
    // guild-scoped leave on the same ordered gateway before joining.
    this._sendGuildVoiceClear(streamer, guildId);
    // NOTE: no sleep between the clear and joinVoice — both voice-state ops
    // travel the SAME ordered gateway WebSocket (client.ws.broadcast), so the
    // null-channel clear is always processed by Discord before the join's
    // real-channel op. Ordering, not wall-clock, guarantees the join is seen
    // as a fresh (null→channel) membership transition rather than a redundant
    // channel→channel no-op. A sleep would only add latency to the join path.
    try {
      this._verbose(`voice: joinVoice start guild=${guildId} channel=${channelId}`);
      const webRtc = await this._raceWithTimeout(
        streamer.joinVoice(guildId, channelId),
        joinTimeoutMs,
        `joinVoice timed out after ${joinTimeoutMs}ms (no VOICE_STATE_UPDATE/VOICE_SERVER_UPDATE — restricted selfbot voice gateway or stale server-side session)`
      );
      this._verbose(`voice: joinVoice resolved guild=${guildId} channel=${channelId}`);
      const link = { guildId, channelId, streamer, webRtc, joinedAt: Date.now(), graceTimer: null, pipeline: null };
      this.voiceLink = link;
      this.playerPresence?.sync();
      return { ok: true, voiceLink: link, reused: false };
    } catch (error) {
      const isTimeout = /timed out after/.test(String((error && error.message) || ''));
      log('error', `voice: joinVoice failed: ${error.message}`);
      try { streamer.leaveVoice(); } catch {}
      this._notifyError(`joinVoice failed: ${error.message}`);
      return { ok: false, message: isTimeout ? M.STREAM_JOIN_TIMEOUT : this._sanitize(error.message || M.STREAM_JOIN_FAILED) };
    }
  }

  _ensurePipeline(link, videoModule) {
    if (link.pipeline) return link.pipeline;
    const control = new AbortController();
    const feeder = this._feederFactory(link.streamer, videoModule);
    const pipeline = {
      streamer: link.streamer, webRtc: null, feeder, control,
      enqueue: [], activeWriter: null,
      writerTask: null, closed: false, playPromise: null, watchdog: null
    };
    link.pipeline = pipeline;
    let resolveReady;
    pipeline.ready = new Promise(resolve => { resolveReady = resolve; });
    pipeline.resolveReady = resolveReady;
    // Create one Discord Go Live/WebRTC connection for the entire voice link.
    // Individual FFmpeg producers are attached beneath it by the feeder.
    const startTimeoutMs = this.config.playStreamStartTimeoutMs || 30000;
    pipeline.playPromise = this._raceWithTimeout(
      Promise.resolve().then(() => {
        if (pipeline.closed) throw new Error('Persistent pipeline closed during startup');
        return feeder.start();
      }),
      startTimeoutMs,
      M.STREAM_PLAY_STREAM_HANG
    ).then(connection => {
      if (!pipeline.closed) {
        // createStream() resolves with the exact connected WebRTC wrapper.
        // Treat that as authoritative instead of polling the library's
        // mutable voiceConnection.streamConnection reference.
        pipeline.webRtc = connection;
        pipeline.resolveReady(true);
      }
      return connection;
    });
    const fail = error => {
      if (pipeline.closed) return;
      this._notifyError(`persistent playStream failed: ${error.message}`);
      pipeline.resolveReady(false);
      void this._serialize(() => this._leaveVoiceLink(link)).catch(error =>
        log('error', `voice: failed-start cleanup failed: ${this._sanitize(error?.message || error)}`));
    };
    pipeline.playPromise.catch(fail);
    return pipeline;
  }

  _prepareSingle(videoModule, piece) {
    const options = this.setupStreamOptions(videoModule, piece.startOffsetSec, piece.durationSec, piece.inputFormat);
    return this._buildDashMerge(videoModule, piece.streamUrl, null, piece.startOffsetSec, options, piece);
  }

  async benchmarkJellyfin(streamUrl, payload = {}) {
    const options = benchmarkOptions(payload);
    if (!options) return { ok: false, message: 'Invalid benchmark stage, duration (3–15 seconds), offset or audio index.' };
    const { durationSec, offsetSec, stage, audioIndex } = options;
    if (this._benchmarkRunning) return { ok: false, message: 'A benchmark is already running.' };
    this._benchmarkRunning = true;
    const requestedAt = Date.now();
    const benchmark = this._serialize(async () => {
      if (Date.now() - requestedAt > 5000) return { ok: false, message: 'Worker is busy. Benchmark was not started.' };
      if (this.voiceLink) return { ok: false, message: 'Leave the voice channel before benchmarking this worker.' };
      if (!['full', 'video-encode'].includes(stage)) {
        const useVaapi = this.config.videoEncoder === 'vaapi' && this.config.hardwareDecode === true;
        const scaleFilter = this._baseScaleFilter(useVaapi, this.config.streamHeight || 1080);
        return { ...await runStage({ input: streamUrl, options, config: this.config, scaleFilter }),
          quality: this.videoQuality(), hardwareDecode: useVaapi };
      }
      const videoModule = await this._video();
      const piece = { streamUrl, startOffsetSec: offsetSec, isLive: false,
        benchmark: { ...options, audioRequired: payload.audioIndex !== undefined } };
      const started = performance.now();
      let frames = 0;
      let mediaSeconds = 0;
      let bytes = 0;
      let timedOut = false;
      let result;
      let timer;
      try {
        result = this._prepareSingle(videoModule, piece);
        result.command.on('start', () => {
          if (timedOut) { try { result.command.kill('SIGKILL'); } catch {} }
        });
        result.command.on('progress', progress => {
          frames = progress.frames || frames;
          const parts = String(progress.timemark || '').split(':').map(Number);
          if (parts.length === 3 && parts.every(Number.isFinite)) mediaSeconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
        });
        result.output.on('data', chunk => { bytes += chunk.length; });
        result.output.on('error', () => {});
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            try { result.command.kill('SIGKILL'); } catch {}
            reject(new Error('Benchmark timeout'));
          }, 40000);
          timer.unref?.();
        });
        await Promise.race([result.promise, deadline]);
        if (!bytes || result.command.process?.exitCode !== 0) return { ok: false, message: 'Benchmark did not complete successfully.' };
        const elapsedSec = (performance.now() - started) / 1000;
        return { ok: true, stage, audioIndex, elapsedSec, durationSec, mediaSeconds, frames, bytes,
          framesPerSecond: frames / elapsedSec, realtimeFactor: mediaSeconds / elapsedSec, quality: this.videoQuality(),
          hardwareDecode: this.config.hardwareDecode === true };
      } catch {
        return { ok: false, message: timedOut ? 'Benchmark timed out.' : 'FFmpeg benchmark failed.' };
      } finally {
        clearTimeout(timer);
        if (result) {
          try { result.command.kill('SIGKILL'); } catch {}
          result.output.destroy();
        }
      }
    });
    return benchmark.finally(() => { this._benchmarkRunning = false; });
  }

  _cancelPiece(piece) {
    if (!piece || piece.control.signal.aborted) return;
    piece.control.abort();
    void piece.browserCapture?.stop();
    try { piece.command?.kill('SIGTERM'); } catch {}
    piece.output?.destroy?.();
  }

  _jitterBufferSec(piece) {
    if (!piece || piece.isFiller || piece.inputFormat === 'lavfi') return 0;
    const seconds = Number(this.config.jitterBufferSec);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : 4;
  }

  // FFmpeg's output PassThrough used to be described as an 8 MiB stall
  // buffer, but attaching the demuxer immediately kept readableLength near
  // zero. Build a real media runway before the timestamp-paced Discord tracks
  // begin draining it. Count only intervals in which producer bytes advance,
  // so a CDN/VPN stall during startup does not consume the requested runway.
  // The capacity threshold and deadline keep very high- and very low-bitrate
  // inputs bounded.
  async _prebuffer(output, piece) {
    const seconds = this._jitterBufferSec(piece);
    if (seconds <= 0 || !output || typeof output.readableLength !== 'number' || output.destroyed || output.readableEnded) return;
    const signal = piece.control?.signal;
    signal?.throwIfAborted?.();
    const capacity = Number(output.readableHighWaterMark) ||
      Math.max(1, Math.round((this.config.pipelineBufferMb || 8) * 1024 * 1024));
    const capacityTarget = Math.max(1, Math.floor(capacity * 0.75));
    const targetActiveMs = seconds * 1000;
    const deadlineMs = Math.max(15000, targetActiveMs * 4);
    const started = Date.now();
    let previousAt = started;
    let previousBytes = Number(output.readableLength) || 0;
    let activeMs = 0;

    await new Promise((resolve, reject) => {
      let interval;
      let exitDeadline;
      let done = false;
      let finishing = false;
      const cleanup = () => {
        if (interval) clearInterval(interval);
        if (exitDeadline) clearTimeout(exitDeadline);
        output.off?.('end', finish);
        output.off?.('finish', finish);
        output.off?.('close', finish);
        output.off?.('error', fail);
        signal?.removeEventListener?.('abort', abort);
      };
      const settle = (fn, value) => {
        if (done) return;
        done = true;
        cleanup();
        fn(value);
      };
      const finish = () => {
        if ((Number(output.readableLength) || 0) === 0) {
          if (finishing || done) return;
          finishing = true;
          // stdout EOF can finish this pipe before stderr closes and fluent
          // emits its real input/encoder failure. Give that verdict a bounded
          // chance to arrive; cancellation still rejects immediately.
          const report = error => {
            const failure = piece.ffmpegFailure ||
              (error && !isAmbiguousPipeClose(error) ? error : null) ||
              new Error('FFmpeg produced no media while buffering');
            if (!failure.ffmpegDetail && piece.command?.getFailureDetail) {
              failure.ffmpegDetail = piece.command.getFailureDetail(failure);
            }
            settle(reject, failure);
          };
          if (piece.promise) {
            exitDeadline = setTimeout(() => report(), 1000);
            Promise.resolve(piece.promise).then(() => report(), report);
          } else report();
        } else settle(resolve);
      };
      const fail = error => settle(reject, error);
      const abort = () => settle(reject, signal.reason || new Error('Playback cancelled while buffering'));
      const sample = () => {
        if (signal?.aborted) { abort(); return; }
        if (output.destroyed || output.readableEnded) { finish(); return; }
        const now = Date.now();
        const bytes = Number(output.readableLength) || 0;
        if (bytes > previousBytes) activeMs += now - previousAt;
        previousBytes = bytes;
        previousAt = now;
        if (activeMs >= targetActiveMs || bytes >= capacityTarget || (bytes > 0 && now - started >= deadlineMs)) finish();
      };
      output.once?.('end', finish);
      output.once?.('finish', finish);
      output.once?.('close', finish);
      output.once?.('error', fail);
      signal?.addEventListener?.('abort', abort, { once: true });
      interval = setInterval(sample, 100);
      sample();
    });
    this._verbose(`media prebuffer ready: ${(Number(output.readableLength) / 1024 / 1024).toFixed(2)}MiB, target=${seconds}s`);
  }

  async _reapPiece(piece) {
    const escalation = setTimeout(() => { try { piece.command?.kill('SIGKILL'); } catch {} }, 2000);
    try {
      // Fluent-ffmpeg can still be preparing/spawning when stop arrives.
      // Its start listener sees the abort; waitForExit covers that race too.
      await piece.waitForExit?.();
      const child = piece.command?.ffmpegProc;
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise(resolve => child.once('close', resolve));
      }
    } finally {
      clearTimeout(escalation);
      piece.telemetry?.stop();
      piece.output?.destroy?.();
      await piece.browserCapture?.stop();
      piece.browserCapture = null;
      if (piece.fillerArtwork?.directory) {
        await fs.promises.rm(piece.fillerArtwork.directory, { recursive: true, force: true }).catch(() => {});
        piece.fillerArtwork = null;
      }
      if (piece.musicArtwork?.directory) {
        stopMusicQueueFrames(piece.musicArtwork);
        await fs.promises.rm(piece.musicArtwork.directory, { recursive: true, force: true }).catch(() => {});
        piece.musicArtwork = null;
      }
    }
  }

  _pump(link, videoModule) {
    const p = link.pipeline;
    if (p.closed || p.writerTask) return;
    p.writerTask = (async () => {
      // !link.paused: while a pause is held, do NOT shift the next queued
      // piece — the loop exits and the .finally below holds (no advance, no
      // grace). $resume clears the flag, re-enqueues the held session, pumps.
      while (!p.closed && !link.paused && !p.qualityUpdating && p.enqueue.length) {
        const piece = p.enqueue.shift();
        piece.musicMode = this.musicMode;
        piece.outputQuality = null;
        // Queue time is not playback time. This also makes recovery after an
        // external channel move resume from the position viewers last saw.
        piece.startedAt = Date.now();
        p.activeWriter = piece;
        this.session = piece; // compatibility: status/volume target active content
        this.playerPresence?.sync();
        let appendTask;
        let clean = false;
        let recoverLive = false;
        let recoverVod = false;
        let vodRecoveryReason = null;
        let resumeFiller = false;
        let liveError = null;
        let stallWatchdog = null;
        let lastVideoFrameAt = 0;
        let stallTriggered = false;
        try {
          if (this._needsSourceResolution(piece)) {
            // Playlist entries keep page URLs in the queue. Resolve the signed
            // media URL only when playback reaches that entry, not hours early.
            const resolved = await require('./sources').resolveSource(piece.sourceInput,
              { ...this.config, musicMode: piece.musicMode, allowJellyfinReference: true });
            piece.control.signal.throwIfAborted();
            if (!resolved?.available || resolved.kind === 'youtube-playlist') {
              const error = new Error(resolved?.note || 'Queued playlist video is unavailable');
              error.code = 'SOURCE_UNAVAILABLE';
              throw error;
            }
            piece.youtubeSourceHeight = resolved.youtubeSourceHeight;
            piece.youtubeResolvedAt = resolved.youtubeResolvedAt;
            piece.streamUrl = resolved.streamUrl || null;
            piece.browserPageUrl = resolved.browserPageUrl || null;
            piece.videoUrl = resolved.videoUrl || null;
            piece.audioUrl = resolved.audioUrl || null;
            piece.isDash = !!(piece.videoUrl && piece.audioUrl);
            piece.isLive = resolved.isLive === true;
            piece.totalDurationSec = resolved.totalDurationSec ?? piece.totalDurationSec;
            piece.chapters = piece.musicMode ? resolved.chapters || null : null;
            piece.presenceTitle = resolved.presenceTitle ?? null;
            piece.presenceDetails = resolved.presenceDetails ?? null;
            piece.programmeDescription = resolved.programmeDescription ?? null;
            piece.shareTvChannel = resolved.shareTvChannel === true;
            piece.shareTvMetadata = resolved.shareTvMetadata === true;
            piece.sourceKind = resolved.sourceKind || resolved.kind;
            piece.contentTitle = piece.shareTvChannel ? resolved.contentTitle || piece.contentTitle : resolved.contentTitle || resolved.title || piece.contentTitle;
            piece.title ||= resolved.title;
            piece.thumbnail ||= resolved.thumbnail;
          }
          this.contentNickname.update(piece);
          this.shareTvNicknameRefresh.sync(piece);
          if (piece.musicMode) {
            let avatarUrl = null;
            try {
              avatarUrl = this.client?.user?.displayAvatarURL?.({ size: 256, extension: 'png', format: 'png' }) ||
                this.client?.user?.avatarURL?.({ size: 256, format: 'png' }) || null;
            } catch { /* Profile image is optional. */ }
            const quality = this._outputQuality(true);
            piece.outputQuality = quality;
            piece.musicArtwork = await createMusicArtwork({
              baseUrl: this.config.dashboardBaseUrl,
              accessCode: this.config.dashboardAccessCode,
              randomCodes: this.config.dashboardRandomCodes,
              workerId: this.config.workerId || this.config.defaultWorkerId || 'primary',
              title: piece.isFiller ? null : piece.title,
              thumbnail: piece.isFiller ? null : piece.thumbnail,
              avatarUrl,
              queue: p.enqueue,
              chapters: piece.chapters,
              getPosition: () => this.positionOf(piece),
              width: quality.width, height: quality.height,
              previous: !piece.isFiller && p.lastCover?.id !== piece.queueId ? p.lastCover : null,
              effects: piece.isFiller ? undefined : this.config.visualizerQuality || 'balanced',
              visualizer: this.config.musicVisualizer !== false,
              signal: piece.control.signal
            });
            p.lastCover = !piece.isFiller && piece.musicArtwork.cover
              ? { id: piece.queueId, cover: piece.musicArtwork.cover } : null;
          } else p.lastCover = null;
          if (piece.isFiller && !piece.musicMode && this.config.dashboardBaseUrl) {
            try {
              let avatarUrl = null;
              try {
                avatarUrl = this.client?.user?.displayAvatarURL?.({ size: 256, extension: 'png', format: 'png' }) ||
                  this.client?.user?.avatarURL?.({ size: 256, format: 'png' }) || null;
              } catch { /* An unavailable profile image must not stop filler playback. */ }
              const artwork = await createFillerArtwork({
                baseUrl: this.config.dashboardBaseUrl,
                accessCode: this.config.dashboardAccessCode,
                randomCodes: this.config.dashboardRandomCodes,
                workerId: this.config.workerId || this.config.defaultWorkerId || 'primary',
                avatarUrl,
                next: piece.upNext,
                width: this.config.streamWidth || 1920,
                height: this.config.streamHeight || 1080,
                signal: piece.control.signal
              });
              piece.fillerArtwork = artwork;
              piece.control.signal.throwIfAborted();
            } catch (error) {
              if (piece.control.signal.aborted) throw error;
              log('error', `filler artwork unavailable; using default screen: ${error.message}`);
            }
          }
          const previewCurrent = () => this.voiceLink === link && !link.closing && !p.closed && p.activeWriter === piece;
          const previewFrame = snapshotPreview({ piece, pipeline: p, manager: this,
            isCurrent: previewCurrent, codec: this._outputCodec(), ffmpegPath: this.config.ffmpegPath });
          piece.previewFrame = previewFrame;
          piece.previewPipeline = p;
          piece.previewCurrent = previewCurrent;
          void this._updateStillPreview(piece);
          if (piece.recoveryAttempt) {
            await sleep(piece.retryDelayMs, undefined, { signal: piece.control.signal });
            if (piece.sourceInput && !piece.browserPageUrl) {
              const resolved = await require('./sources').resolveSource(piece.sourceInput,
                { ...this.config, musicMode: piece.musicMode, allowJellyfinReference: true });
              piece.control.signal.throwIfAborted();
              if (!resolved?.available || resolved.isLive !== piece.isLive) {
                throw new Error(resolved?.note || 'Source unavailable during recovery');
              }
              piece.streamUrl = resolved.streamUrl || null;
              piece.videoUrl = resolved.videoUrl || null;
              piece.audioUrl = resolved.audioUrl || null;
              piece.isDash = !!(piece.videoUrl && piece.audioUrl);
              piece.presenceTitle = resolved.presenceTitle ?? null;
              piece.presenceDetails = resolved.presenceDetails ?? null;
              piece.programmeDescription = resolved.programmeDescription ?? null;
              piece.shareTvChannel = resolved.shareTvChannel === true;
              piece.shareTvMetadata = resolved.shareTvMetadata === true;
              piece.sourceKind = resolved.sourceKind || resolved.kind;
              piece.contentTitle = piece.shareTvChannel ? resolved.contentTitle || piece.contentTitle : resolved.contentTitle || resolved.title || piece.contentTitle;
              this.contentNickname.update(piece);
              this.shareTvNicknameRefresh.sync(piece);
            }
          }
          if (piece.browserPageUrl) {
            piece.browserCapture = await browserStream.startBrowserStream(
              piece.browserPageUrl, this.config, piece.control.signal);
            piece.control.signal.throwIfAborted();
            piece.streamUrl = piece.browserCapture.url;
            piece.isLive = true;
            log('info', `browser capture ready: audio=${piece.browserCapture.hasAudio ? 'captured' : 'silence'}`);
          }
          // Apply changes at the producer boundary, after the previous append drains.
          const output = piece.outputQuality || this._outputQuality(piece.musicMode);
          if (p.feeder?.updateVideoQuality && Object.keys(output).some(key => p.feeder[key] !== output[key])) {
            await p.feeder.updateVideoQuality(output);
          }
          const result = piece.musicMode
            ? this._buildDashMerge(videoModule, piece.streamUrl || piece.videoUrl, piece.audioUrl,
              piece.startOffsetSec, this.setupStreamOptions(videoModule, piece.startOffsetSec), piece)
            : piece.isDash
            ? this._buildDashMerge(videoModule, piece.videoUrl, piece.audioUrl, piece.startOffsetSec,
              this.setupStreamOptions(videoModule, piece.startOffsetSec), piece)
            : this._prepareSingle(videoModule, piece);
          if (!result?.output || !result.command) throw new Error(M.STREAM_START_FAILED);
          Object.assign(piece, { command: result.command, output: result.output, promise: result.promise,
            volume: result.controller, waitForExit: result.waitForExit });
          result.command.on('start', () => {
            if (piece.control.signal.aborted) { try { result.command.kill('SIGTERM'); } catch {} }
          });
          let finish;
          let reject;
          const completion = new Promise((resolve, fail) => { finish = resolve; reject = fail; });
          completion.catch(() => { /* observed after buffering, including startup failures */ });
          const failure = (error, stdout, stderr) => {
            if (stderr || error?.ffmpegDetail) {
              error.ffmpegDetail = error.ffmpegDetail || this._ffmpegErrorDetail(error, stderr, { video: piece.videoUrl || piece.streamUrl, audio: piece.audioUrl });
            }
            if (piece.control.signal.aborted) { finish(); return; }
            if (isAmbiguousPipeClose(error)) {
              const code = result.command.ffmpegProc?.exitCode ?? result.command.process?.exitCode;
              clean = code === 0;
              log('info', `stream ended: pipe closed; ffmpegExit=${code ?? 'unknown'}`);
              piece.ambiguous = true;
              finish();
            } else {
              piece.ffmpegFailure = error;
              reject(error);
            }
            result.output.destroy?.();
          };
          result.command.on('end', () => { clean = true; finish(); });
          result.command.on('error', failure);
          result.output.on('error', failure);
          piece.control.signal.addEventListener('abort', () => finish(), { once: true });
          result.promise?.then(() => finish(), failure);
          this._startPieceTelemetry(link, piece);
          await this._prebuffer(result.output, piece);
          if (piece.ffmpegFailure) throw piece.ffmpegFailure;
          appendTask = p.feeder.append(result.output, piece.control.signal, (frameMs, frame, isKeyframe) => {
            if (Number.isFinite(frameMs) && frameMs > 0) {
              piece.playedSec = (piece.playedSec || 0) + frameMs / 1000;
              lastVideoFrameAt = Date.now();
            }
            piece.previewFrame?.(frame, isKeyframe);
          }, { syncVideoToAudio: piece.isLive || piece.isFiller, voiceAudio: piece.musicMode && !piece.isFiller });
          if (!piece.isLive && !piece.isFiller && piece.sourceInput) {
            const configuredMs = Number(this.config.vodStallTimeoutMs);
            const timeoutMs = Number.isFinite(configuredMs) && configuredMs > 0 ? configuredMs : 8000;
            stallWatchdog = setInterval(() => {
              if (p.feeder.connection?.ready === false) {
                if (lastVideoFrameAt) lastVideoFrameAt = Date.now();
                return;
              }
              if (!stallTriggered && lastVideoFrameAt && !piece.control.signal.aborted &&
                  Date.now() - lastVideoFrameAt >= timeoutMs) {
                stallTriggered = true;
                const error = new Error('VOD video stopped producing frames');
                error.code = 'VIDEO_STALL';
                failure(error);
              }
            }, Math.max(20, Math.min(1000, timeoutMs / 2)));
            stallWatchdog.unref?.();
          }
          await Promise.all([appendTask, completion]);
          if (!piece.control.signal.aborted && piece.isLive) recoverLive = true;
          else if (!piece.control.signal.aborted && !piece.isFiller) {
            const remaining = Number(piece.totalDurationSec) - this.positionOf(piece);
            if (piece.sourceInput && Number.isFinite(piece.totalDurationSec) &&
                piece.totalDurationSec > 0 && remaining > 30) {
              recoverVod = true;
              vodRecoveryReason = 'early EOF';
              const exit = piece.command?.ffmpegProc?.exitCode ?? piece.command?.process?.exitCode;
              this.appDiagnostics.event('vod-interruption', { reason: 'early-EOF', positionSec: Math.round(this.positionOf(piece)), ffmpegExit: Number.isInteger(exit) ? exit : null });
              log('warn', `VOD interruption: reason=early-EOF ffmpeg_exit=${Number.isInteger(exit) ? exit : 'unknown'} ` +
                `position_s=${Math.round(this.positionOf(piece))} remaining_s=${Math.round(remaining)}`);
            } else this._notifyEnded(piece, clean);
          }
        } catch (error) {
          if (!piece.control.signal.aborted && !p.closed) {
            if (piece.isLive) {
              recoverLive = true;
              liveError = error;
              if (piece.browserPageUrl) {
                const detail = String(error?.message || error)
                  .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
                  .replace(/[\r\n\t]+/g, ' ').slice(-400);
                log('warn', `browser playback failed: ${this._sanitize(detail)}`);
              }
            }
            else if (error.code === 'SOURCE_UNAVAILABLE') {
              this._notifyError(`Playlist item skipped: ${piece.title || piece.sourceInput}: ${error.message}`);
            }
            else if (piece.sourceInput && !piece.isFiller) {
              recoverVod = true;
              vodRecoveryReason = error.code === 'AV_SYNC_LOST' ? 'audio/video sync lost'
                : error.code === 'VIDEO_STALL' ? 'video stalled' : 'FFmpeg error';
              const detail = String(error?.ffmpegDetail || error?.message || error)
                .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
                .replace(/[\r\n\t]+/g, ' ').slice(-2048);
              const exit = piece.command?.ffmpegProc?.exitCode ?? piece.command?.process?.exitCode;
              this.appDiagnostics.event('vod-interruption', { reason: vodRecoveryReason, positionSec: Math.round(this.positionOf(piece)), ffmpegExit: Number.isInteger(exit) ? exit : null });
              log('warn', `VOD interruption: reason=${vodRecoveryReason} ffmpeg_exit=${Number.isInteger(exit) ? exit : 'unknown'} ` +
                `position_s=${Math.round(this.positionOf(piece))} producer_buf=${piece.output?.readableLength || 0} ` +
                `detail=${this._sanitize(detail)}`);
            }
            else this._notifyError(`ffmpeg error: ${error.message}`);
          }
        } finally {
          if (stallWatchdog) clearInterval(stallWatchdog);
          resumeFiller = !piece.control.signal.aborted && !piece.isLive && !piece.isFiller;
          this._cancelPiece(piece);
          await appendTask?.catch(() => {});
          await this._reapPiece(piece);
          if (this.session === piece) this.session = null;
          p.activeWriter = null;
        }
        if (recoverLive && !p.closed && !link.paused && !p.qualityUpdating && p.enqueue.length === 0) {
          const activeMs = Date.now() - piece.startedAt;
          const attempt = activeMs >= 30000 ? 1 : (piece.recoveryAttempt || 0) + 1;
          if (attempt <= 8) {
            const retryDelayMs = Math.min(1000 * 2 ** (attempt - 1), 10000);
            const retry = this._reopenSession(link, piece, { offsetSec: 0 });
            retry.recoveryAttempt = attempt;
            retry.retryDelayMs = retryDelayMs;
            p.enqueue.unshift(retry);
            const ffmpegExit = piece.command?.ffmpegProc?.exitCode ?? piece.command?.process?.exitCode;
            log('warn', `live source interrupted; retry ${attempt}/8 in ${retryDelayMs}ms ` +
              `ffmpeg_exit=${Number.isInteger(ffmpegExit) ? ffmpegExit : 'unknown'} ` +
              `reason=${liveError ? 'ffmpeg-error' : ffmpegExit === 0 ? 'EOF' : 'process-ended'}`);
          } else {
            this._notifyError('Live stream could not be recovered after 8 attempts');
          }
        }
        // Music queue additions must not turn a recoverable interruption of
        // the current track into a silent skip. Keep its bounded retry ahead
        // of the songs that were just queued.
        if (recoverVod && !p.closed && !p.qualityUpdating && !link.paused && (piece.musicMode || p.enqueue.length === 0)) {
          const activeMs = Date.now() - piece.startedAt;
          const attempt = activeMs >= 30000 ? 1 : (piece.recoveryAttempt || 0) + 1;
          const offsetSec = Math.round(this.positionOf(piece));
          if (attempt <= 3 && (!piece.totalDurationSec || offsetSec < piece.totalDurationSec - 5)) {
            const retry = this._reopenSession(link, piece, { offsetSec });
            retry.recoveryAttempt = attempt;
            retry.retryDelayMs = Math.min(attempt * 1000, 3000);
            p.enqueue.unshift(retry);
            log('warn', `VOD ${vodRecoveryReason}; reopening at ${offsetSec}s (attempt ${attempt}/3)`);
          } else {
            this._notifyError('VOD playback could not be recovered');
          }
        }
        // A finished VOD must leave encoded frames on the persistent Go Live
        // connection. Recovery and queued content take precedence; the
        // placeholder is only used when nothing else will play next.
        if (resumeFiller && !p.closed && !link.paused && p.enqueue.length === 0) {
          p.enqueue.push(this._placeholder(link));
        }
      }
    })().finally(() => {
      p.writerTask = null;
      if (p.closed || p.qualityUpdating) return;
      // PAUSE-HOLD: while a pause is requested, the active writer was just
      // cancelled but the queued items are HELD — do not advance to the next
      // piece and do NOT start the leave/grace timer. The muxer + go-live
      // session stay open. $resume re-enqueues the held session and pumps.
      if (link.paused) {
        log('info', `pause-hold: link ${link.channelId} holding queue (grace suppressed)`);
        return;
      }
      if (p.enqueue.length) this._pump(link, videoModule);
      else this._startGraceTimer(link, 'queue empty');
    });
    p.writerTask.catch(error => this._notifyError(`content queue failed: ${error.message}`));
  }

  async _leaveVoiceLink(link) {
    if (!link) return;
    if (link.closing) return link.closing;
    const startedAt = Date.now();
    const trace = phase => {
      this.voiceTeardownPhase = phase;
      log('info', `voice: teardown phase=${phase} guild=${link.guildId} channel=${link.channelId} elapsed_ms=${Date.now() - startedAt}`);
    };
    const closing = (async () => {
      trace('begin');
      if (this.deriveVoiceChannelStatus && this.releaseVoiceStatus) {
        try { await this.releaseVoiceStatus(link); } catch { /* status cleanup must never block leaving voice */ }
      }
      this._clearGraceTimer(link);
      const p = link.pipeline;
      if (p) {
        p.closed = true;
        p.enqueue.length = 0;
        clearInterval(p.watchdog);
        if (p.burstEndTimer) { clearTimeout(p.burstEndTimer); p.burstEndTimer = null; }
        p.resolveReady(false);
        trace('abort-pipeline');
        p.control.abort(); // playStream's normal cleanup owns stopStream
        // Before its abort listener exists (demux/handshake), explicitly stop.
        if (link.streamer.voiceConnection?.streamConnection) {
          try { link.streamer.stopStream(); } catch (error) {
            log('error', `voice: stopStream failed: ${error.message}`);
          }
        }
        this._cancelPiece(p.activeWriter);
        p.feeder.interrupt();
        trace('pipeline-interrupted');
      }
      // Leaving voice must not depend on native demuxer/FFmpeg cleanup. A
      // stalled writer can take the full cleanup timeout (or block in native
      // code), while the user has already asked to leave the call.
      if (this.session?.voiceLink === link) this.session = null;
      log('info', `voice: leave requested guild=${link.guildId} channel=${link.channelId}`);
      trace('leave-voice');
      try { link.streamer.leaveVoice(); } catch (error) {
        log('error', `voice: leaveVoice failed: ${error.message}`);
      }
      trace('send-voice-clear');
      this._sendGuildVoiceClear(link.streamer, link.guildId);
      // Give the gateway/REST fallback a chance to confirm the disconnect
      // before native demux cleanup can block the event loop. The old order
      // started closeAllDemuxers() immediately after sending the clear, so a
      // stuck native close could prevent the leave ACK and even its timer from
      // running; Stop appeared to die at phase=cleanup-media.
      trace('await-leave-confirmation');
      let left = false;
      try { left = await this._confirmVoiceLeave(link); }
      catch (error) {
        log('error', `voice: leave confirmation failed guild=${link.guildId}: ${this._sanitize(error?.message || String(error))}`);
      }
      link.disconnectFailed = !left;
      if (left) {
        log('info', `voice: leave confirmed guild=${link.guildId}`);
        if (this.voiceLink === link) this.voiceLink = null;
      }
      trace(`leave-result left=${left}`);
      if (p) {
        // Start native demux cleanup BEFORE waiting for writerTask. The writer
        // can itself be blocked in demux(), so the old ordering deadlocked:
        // writer waited for demux close while teardown waited for writer.
        trace('cleanup-media');
        const demuxCleanup = demuxGuard.closeAllDemuxers();
        const cleanupTimeoutMs = this._cleanupTimeoutMs();
        try {
          await this._raceWithTimeout(
            Promise.allSettled([p.writerTask, demuxCleanup, p.feeder.close()]),
            cleanupTimeoutMs,
            `stream cleanup timed out after ${cleanupTimeoutMs}ms`
          );
          trace('cleanup-media-settled');
        } catch (error) {
          // A dead native demuxer must never retain the serialized command
          // queue. Its inputs/processes are already aborted and destroyed.
          log('error', `voice: ${error.message}; continuing forced teardown`);
          trace('cleanup-media-timeout');
        }
      }
      trace(`complete left=${left}`);
      return left;
    })();
    link.closing = closing;
    this.playerPresence?.sync();
    try { return await closing; }
    catch (error) {
      log('error', `voice: teardown failed phase=${this.voiceTeardownPhase} guild=${link.guildId} channel=${link.channelId}: ${this._sanitize(error?.message || String(error))}`);
      throw error;
    }
    finally { if (link.closing === closing) link.closing = null; }
  }

  async stop(expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return false;
      if (this.voiceLink) return this._leaveVoiceLink(this.voiceLink);
      else if (this.session) await this.teardown(this.session);
      return true;
    });
  }

  async leaveChannel() { await this.stop(); }

  // Compatibility for callers holding an old piece. Never ends only its track.
  async teardown(piece) {
    if (piece?.voiceLink) return this._leaveVoiceLink(piece.voiceLink);
    if (!piece) return;
    piece.streamer?.stopStream?.();
    piece.control?.abort?.();
    piece.command?.kill?.('SIGTERM');
    piece.output?.destroy?.();
    piece.telemetry?.stop?.();
    await demuxGuard.closeAllDemuxers();
    if (piece.streamer && piece.streamer === this._streamer) piece.streamer.leaveVoice?.();
    if (this.session === piece) this.session = null;
  }

  _fillerOnJoin() { return this.config.fillerOnJoin !== false; }
  _fillerDurationSec() {
    return this.config.fillerDurationSec > 0 ? this.config.fillerDurationSec : Math.max(this._graceMs() / 500, 300);
  }

  _placeholder(link) {
    return this._piece(link, { streamUrl: 'testsrc=size=1280x720:rate=30', inputFormat: 'lavfi',
      durationSec: this._fillerDurationSec(), isFiller: true, title: 'placeholder' });
  }

  // Short filler inserted BEFORE a new real piece when a real piece is already
  // active or queued, so the transition between real streams is a clean
  // "…current real → N-second filler → new real". Uses the SAME testsrc/lavfi
  // path as the join placeholder (identical output codec params) so it always
  // coexists with real content on the persistent NUT muxer.
  //
  // Enabled unless the operator explicitly set the duration to 0. (The config
  // loader defaults to 15; tests that want a deterministic "no buffer" state
  // pass streamBufferSec: 0.)
  _gapFillerEnabled() {
    return this.queueGapSeconds !== 0;
  }

  _gapFillerDurationSec() {
    return this.queueGapSeconds;
  }

  _gapFiller(link, nextPiece = null) {
    return this._piece(link, { streamUrl: 'testsrc=size=1280x720:rate=30', inputFormat: 'lavfi',
      durationSec: this._gapFillerDurationSec(), isFiller: true, title: 'buffer',
      upNext: nextPiece ? { title: nextPiece.title, thumbnail: nextPiece.thumbnail } : null });
  }

  _needsSourceResolution(piece) {
    if (piece.isFiller || !piece.sourceInput) return false;
    if (!piece.streamUrl && !piece.videoUrl) return true;
    if (piece.sourceKind !== 'youtube') return false;
    return piece.youtubeSourceHeight !== require('./sources').youtubeSourceHeight(this.config) ||
      !piece.youtubeResolvedAt || Date.now() - piece.youtubeResolvedAt > 60000;
  }

  _piece(link, args) {
    const isFiller = !!args.isFiller;
    // isLive: continuous live feed (HLS/MPEG-TS) → not seekable; a VOD/filler
    // is seekable. Filler (local testsrc) is NOT live. totalDurationSec is
    // null when unknown (live streams, most direct VODs); fillers carry their
    // fixed duration. sourceUrl = the re-openable http(s) url for the piece
    // (DASH reopens from videoUrl/audioUrl). Backward compatible: purely
    // additive, existing consumers ignore the extra fields.
    const isLive = isFiller ? false : (args.isLive === true);
    const totalDurationSec = isFiller
      ? (Number.isFinite(args.durationSec) ? args.durationSec : null)
      : (Number.isFinite(args.totalDurationSec) ? args.totalDurationSec : null);
    const sourceUrl = isFiller
      ? (args.streamUrl || null)
      : (args.videoUrl || args.audioUrl || args.streamUrl || null);
    return { ...args, queueId: args.queueId || crypto.randomUUID(),
      guildId: link.guildId, channelId: link.channelId,
      streamer: link.streamer, voiceLink: link, control: new AbortController(),
      startedAt: Date.now(), playedSec: 0, isFiller, isDash: !!(args.videoUrl && args.audioUrl),
      playType: 'go-live', isLive, totalDurationSec, sourceUrl };
  }

  async ensureChannel(guildId, channelId, expectedVoice) {
    if (!guildId || !channelId) return { ok: false, message: M.STREAM_NEED_CHANNEL };
    const result = await this._serialize(async () => {
      if (expectedVoice && (expectedVoice.guildId !== guildId || expectedVoice.channelId !== channelId || !this._matchesExpectedVoice(expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };

      const channel = this.client.channels.cache.get(channelId) || await this.client.channels.fetch(channelId);
      if (!channel) return { ok: false, message: M.STREAM_NO_CHANNEL };
      const videoModule = await this.preparePlayback(await this._video());
      if (expectedVoice && (expectedVoice.guildId !== guildId || expectedVoice.channelId !== channelId || !this._matchesExpectedVoice(expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };
      const r = await this._ensureVoiceLink(guildId, channelId, videoModule);
      if (!r.ok) return r;
      const link = r.voiceLink;
      let fillerStarted = false;
      if (!link.pipeline && this._fillerOnJoin()) {
        const p = this._ensurePipeline(link, videoModule);
        p.enqueue.push(this._placeholder(link));
        this._pump(link, videoModule);
        fillerStarted = true;
      } else if (!link.pipeline?.activeWriter && !link.pipeline?.enqueue.length) {
        this._startGraceTimer(link, 'join renewed');
      }
      return { ...r, fillerStarted };
    });
    if (result.ok && result.voiceLink.pipeline && !await result.voiceLink.pipeline.ready) {
      return { ok: false, message: M.STREAM_PLAY_STREAM_HANG };
    }
    return result;
  }

  async startFiller(guildId, channelId) { return this.ensureChannel(guildId, channelId); }

  async _updateStillPreview(piece) {
    if (!piece.previewPipeline || piece.control.signal.aborted || !piece.previewCurrent()) return;
    piece.previewRequest?.abort();
    const request = new AbortController();
    piece.previewRequest = request;
    const signal = AbortSignal.any([piece.control.signal, request.signal]);
    let imageOverride;
    if (this.contentSnapshotPreview) {
      piece.previewFallbackWanted = true;
      piece.previewImageFailed = false;
      return true;
    }
    if (!this.contentAwareImagePreview) {
      piece.previewFallbackWanted = false;
      let avatarUrl = null;
      try { avatarUrl = this.client?.user?.displayAvatarURL?.({ size: 128, extension: 'png', format: 'png' }) ||
        this.client?.user?.avatarURL?.({ size: 128, format: 'png' }) || null; } catch {}
      try { imageOverride = await createQrPreview({ baseUrl: this.config.dashboardBaseUrl,
        workerId: this.config.workerId || this.config.defaultWorkerId || 'primary',
        accessCode: this.config.dashboardAccessCode, randomCodes: this.config.dashboardRandomCodes,
        avatarUrl, signal }); } catch { return false; }
      if (!imageOverride || signal.aborted) return false;
    }
    const uploaded = await uploadStreamPreview({ piece, pipeline: piece.previewPipeline, signal, imageOverride,
      isCurrent: () => piece.previewRequest === request && piece.previewCurrent(),
      onFailure: reason => this._verbose(`Discord still preview unavailable (${reason || 'unknown'})`) });
    if (!signal.aborted && piece.previewRequest === request) {
      piece.previewImageFailed = !uploaded || piece.previewSourceImageFailed || !piece.thumbnail;
      return !piece.previewImageFailed;
    }
    return false;
  }

  setContentPreview(enabled, snapshotEnabled = enabled ? false : this.contentSnapshotPreview) {
    if (enabled && snapshotEnabled) return { ok: false, message: 'Preview modes are mutually exclusive.' };
    this.contentAwareImagePreview = enabled;
    this.contentSnapshotPreview = snapshotEnabled === true;
    this.previewModeController.abort();
    this.previewModeController = new AbortController();
    const piece = this.session;
    if (piece) {
      piece.previewRequest?.abort();
      piece.previewFallbackWanted = false;
      piece.previewProgrammeKey = null;
      void this._updateStillPreview(piece);
    }
    this.shareTvNicknameRefresh.stop();
    this.shareTvNicknameRefresh.sync(piece);
    return { ok: true, enabled, snapshotEnabled: this.contentSnapshotPreview };
  }

  setContentNickname(enabled) {
    this.deriveNicknameFromContent = enabled;
    this.contentNickname.setEnabled(enabled);
    this.shareTvNicknameRefresh.sync(this.session);
    if (enabled && this.voiceLink && !this.voiceLink.paused) this.contentNickname.update(this.session);
    return { ok: true, enabled };
  }

  setVoiceChannelStatus(enabled) {
    this.deriveVoiceChannelStatus = enabled;
    this.shareTvNicknameRefresh.sync(this.session);
    return { ok: true, enabled };
  }

  async setQueueGap(seconds) {
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 300) {
      return { ok: false, message: 'Between-video interval must be an integer from 0 to 300 seconds.' };
    }
    return this._serialize(async () => {
      this.queueGapSeconds = seconds;
      const link = this.voiceLink;
      const pipeline = link?.pipeline;
      if (pipeline) {
        const current = link.paused ? link.pausedSession : pipeline.activeWriter;
        let realAhead = !!current && !current.isFiller;
        // Rebuild pending countdowns only; the active source keeps playing.
        const pending = pipeline.enqueue.filter(piece => !(piece.isFiller && piece.title === 'buffer'));
        const rebuilt = [];
        for (const piece of pending) {
          const upcoming = !piece.isFiller && piece.queueId !== current?.queueId;
          if (upcoming && realAhead && seconds > 0 && !this.musicMode) rebuilt.push(this._gapFiller(link, piece));
          rebuilt.push(piece);
          if (!piece.isFiller) realAhead = true;
        }
        pipeline.enqueue.splice(0, pipeline.enqueue.length, ...rebuilt);
      }
      return { ok: true, seconds };
    });
  }

  // Keep the saved video preset separate from the format of the active producer.
  _outputQuality(music = this.musicMode) {
    const video = this.videoQuality();
    const frameRate = this.config.streamFrameRate || 30;
    if (!music) return { ...video, frameRate };
    return { width: Math.min(video.width, 1920), height: Math.min(video.height, 1080),
      frameRate: Math.min(frameRate, 24), bitrateKbps: Math.min(video.bitrateKbps, 4000) };
  }

  videoQuality() {
    return { width: this.config.streamWidth || 1920, height: this.config.streamHeight || 1080,
      bitrateKbps: this.config.streamBitrate || 4000 };
  }

  async setVideoQuality({ height, bitrateKbps } = {}) {
    return this._serialize(async () => {
      const previous = this.videoQuality();
      const widths = { 720: 1280, 1080: 1920, 1440: 2560, 2160: 3840 };
      if ((!Object.hasOwn(widths, height) && height !== previous.height) ||
          !Number.isInteger(height) || height < 1 || height > 4320 ||
          (![2000, 4000, 6000, 8000, 12000, 16000, 20000, 30000].includes(bitrateKbps) && bitrateKbps !== previous.bitrateKbps) ||
          !Number.isInteger(bitrateKbps) || bitrateKbps < 1 || bitrateKbps > 100000) {
        return { ok: false, message: 'Choose a supported resolution and bitrate.' };
      }
      const next = { width: height === previous.height ? previous.width : widths[height], height, bitrateKbps };
      if (next.height === previous.height && bitrateKbps === previous.bitrateKbps) return { ok: true, restarted: false };
      const link = this.voiceLink;
      const pipeline = link?.pipeline;
      if (!pipeline || this.musicMode) {
        // Changing the saved preset during a song takes effect on the next producer.
        this.config = { ...this.config, streamWidth: next.width, streamHeight: height, streamBitrate: bitrateKbps };
        return { ok: true, restarted: false };
      }
      // Resolve dependencies before stopping the old producer. The Go Live
      // transport survives this change; only the normalized encoder is reopened.
      let videoModule;
      try { videoModule = await this.preparePlayback(await this._video()); }
      catch { return { ok: false, message: 'Unable to prepare the video quality change.' }; }
      const wasPaused = !!link.paused;
      const writer = pipeline.activeWriter;
      // A seek or mode toggle can leave its replacement waiting while the
      // cancelled writer drains. That queued piece is the latest intent.
      const pending = !wasPaused && writer && pipeline.enqueue.find(piece => piece.queueId === writer.queueId);
      const active = wasPaused ? link.pausedSession : pending || writer;
      let position = wasPaused ? link.pausedPositionSec : pending ? pending.startOffsetSec || 0
        : active ? this.positionOf(active) : 0;
      let refreshed = null;
      if (active?.sourceKind === 'youtube' && active.sourceInput && height !== previous.height) {
        try {
          refreshed = await require('./sources').resolveSource(active.sourceInput,
            { ...this.config, streamHeight: height, musicMode: this.musicMode });
          if (!refreshed?.available || refreshed.kind === 'youtube-playlist' ||
              (refreshed.isLive === true) !== (active.isLive === true)) throw new Error('Source unavailable or changed live status');
        } catch { return { ok: false, message: 'Unable to resolve YouTube at the selected quality; previous settings retained.' }; }
        if (this.voiceLink !== link || link.pipeline !== pipeline || pipeline.closed || link.closing ||
            !!link.paused !== wasPaused || (wasPaused ? link.pausedSession !== active :
              pipeline.activeWriter !== writer || (pending && !pipeline.enqueue.includes(pending)))) {
          return { ok: false, message: 'Playback changed while resolving YouTube quality; retry the quality change.' };
        }
        if (!wasPaused && !pending) position = this.positionOf(active);
      }
      const reopen = () => {
        if (!active) return null;
        if (!active.isFiller) return this._reopenSession(link, active, { offsetSec: active.isLive ? 0 : position });
        // Keep a transition's artwork, queue identity and remaining countdown.
        return this._piece(link, { streamUrl: active.streamUrl, inputFormat: active.inputFormat,
          durationSec: Math.max(1, (active.durationSec || this._fillerDurationSec()) - (position || 0)),
          isFiller: true, title: active.title, queueId: active.queueId, upNext: active.upNext });
      };
      pipeline.qualityUpdating = true;
      let failure = null;
      try {
        this._cancelPiece(pipeline.activeWriter);
        await this._raceWithTimeout(pipeline.writerTask, 5000, 'Timed out stopping the previous video encoder');
        if (link.closing || pipeline.closed || this.voiceLink !== link) throw new Error('Stream connection changed');
        const nextQueue = pipeline.enqueue.map(piece => piece.isFiller && piece !== pending ? this._copyQueuedPiece(link, piece) : piece);
        await pipeline.feeder.updateVideoQuality(next);
        this.config = { ...this.config, streamWidth: next.width, streamHeight: height, streamBitrate: bitrateKbps };
        if (refreshed) {
          Object.assign(active, { streamUrl: refreshed.streamUrl || null, videoUrl: refreshed.videoUrl || null,
            audioUrl: refreshed.audioUrl || null, browserPageUrl: null,
            youtubeSourceHeight: refreshed.youtubeSourceHeight, youtubeResolvedAt: refreshed.youtubeResolvedAt });
        }
        // Filler artwork is generated when the fresh piece reaches the pump.
        pipeline.enqueue = nextQueue;
      } catch (error) {
        failure = error;
      } finally {
        pipeline.qualityUpdating = false;
        if (!pipeline.closed && this.voiceLink === link) {
          if (!wasPaused) {
            if (pending) {
              const index = pipeline.enqueue.indexOf(pending);
              if (index !== -1) pipeline.enqueue.splice(index, 1);
            }
            const replacement = reopen();
            if (replacement) pipeline.enqueue.unshift(replacement);
            if (!pipeline.writerTask && pipeline.enqueue.length) this._pump(link, videoModule);
          }
          this.playerPresence?.sync();
        }
      }
      if (failure) return { ok: false, message: 'Unable to apply video quality; previous settings retained.' };
      return { ok: true, restarted: !!active && !wasPaused };
    });
  }

  setQueueLimit(limit) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return { ok: false, message: 'Queue limit must be an integer from 1 to 1000.' };
    }
    this.queueLimit = limit;
    return { ok: true, limit };
  }

  // Internal buffers and the current/paused item do not occupy waiting slots.
  _queuedMediaCount(link = this.voiceLink, queue = link?.pipeline?.enqueue || []) {
    const currentId = (link?.paused ? link.pausedSession : link?.pipeline?.activeWriter)?.queueId;
    return queue.filter(piece => !piece.isFiller && (!currentId || piece.queueId !== currentId)).length;
  }

  status() {
    const link = this.voiceLink;
    if (!link) return null;
    const piece = link.paused ? link.pausedSession : this.session;
    const current = piece ? this._queueItem(piece) : null;
    const output = piece?.outputQuality || this._outputQuality();
    // ShareTV EPG refreshes replace contentTitle while the live session keeps
    // its original queue label. Publish the current programme to every player.
    if (current && (piece.shareTvChannel || piece.shareTvMetadata) && !piece.isFiller && piece.contentTitle) {
      current.title = piece.contentTitle;
    }
    const rtcBytesSent = link.pipeline?.feeder?.rtcBytesSent || 0;
    const now = Date.now();
    const previous = this._statusRateSample;
    if (!previous || previous.link !== link) this._statusRtcKbps = null;
    if (previous && previous.link === link && now - previous.at >= 1000) {
      this._statusRtcKbps = rtcBytesSent >= previous.bytes
        ? Math.round((rtcBytesSent - previous.bytes) * 8 / (now - previous.at)) : null;
    }
    if (!previous || previous.link !== link || now - previous.at >= 1000) {
      this._statusRateSample = { link, at: now, bytes: rtcBytesSent };
    }
    return { guildId: link.guildId, channelId: link.channelId, voiceJoinedAt: link.joinedAt,
      streamUrl: /^jellyfin:/i.test(piece?.sourceInput || '') ? null : piece?.videoUrl || piece?.streamUrl || null,
      title: (piece?.shareTvChannel || piece?.shareTvMetadata) && !piece.isFiller && piece.contentTitle ? piece.contentTitle : piece?.title || null,
      startedAt: piece?.startedAt || link.joinedAt,
      elapsedMs: Date.now() - (piece?.startedAt || link.joinedAt),
      alive: !link.closing && !link.disconnectFailed, inChannel: true, isFiller: !!piece?.isFiller,
      queued: link.pipeline?.enqueue.length || 0,
      paused: !!link.paused, isLive: !!piece?.isLive,
      progressOverlay: this.progressOverlay, musicMode: this.musicMode,
      deriveNicknameFromContent: this.deriveNicknameFromContent,
      contentAwareImagePreview: this.contentAwareImagePreview,
      contentSnapshotPreview: this.contentSnapshotPreview,
      positionSec: piece ? Math.round(link.paused && Number.isFinite(link.pausedPositionSec)
        ? link.pausedPositionSec : this.positionOf(piece)) : null,
      current,
      transition: piece?.isFiller && piece.upNext ? { kind: 'up-next' } : null,
      musicChapters: this.musicMode && !piece?.isFiller ? piece?.chapters || null : null,
      currentChapter: this.musicMode && !piece?.isFiller
        ? this._currentChapter(piece, link.paused && Number.isFinite(link.pausedPositionSec)
          ? link.pausedPositionSec : this.positionOf(piece)) : null,
      queue: (link.pipeline?.enqueue || [])
        .filter(item => !piece || item.queueId !== piece.queueId)
        .map(item => this._queueItem(item)),
      stats: {
        videoCodec: this._outputCodec(), videoEncoder: this.config.videoEncoder || 'software',
        targetBitrateKbps: output.bitrateKbps, width: output.width, height: output.height, fps: output.frameRate,
        rtcBytesSent, rtcBitrateKbps: this._statusRtcKbps
      } };
  }

  _queueItem(piece) {
    return { id: piece.queueId, sourceKind: piece.sourceKind || null, contentTitle: piece.contentTitle || null, title: piece.title || (piece.isFiller ? 'Filler' : 'Untitled video'),
      thumbnail: /^jellyfin:/i.test(piece.sourceInput || '') ? null : piece.thumbnail || null,
      presenceTitle: presenceText(String(piece.presenceTitle || '').slice(0, 16000)).slice(0, 500) || null,
      presenceDetails: presenceText(String(piece.presenceDetails || '').slice(0, 16000)).slice(0, 1000) || null,
      programmeDescription: presenceText(String(piece.programmeDescription || '').slice(0, 16000)).slice(0, 1000) || null,
      isFiller: !!piece.isFiller, isLive: !!piece.isLive,
      durationSec: Number.isFinite(piece.totalDurationSec) ? piece.totalDurationSec : null };
  }

  _currentChapter(piece, positionSec) {
    const chapters = piece?.chapters;
    if (!Array.isArray(chapters)) return null;
    for (let i = chapters.length - 1; i >= 0; i--) {
      if (positionSec >= chapters[i].startSec) return { ...chapters[i], index: i };
    }
    return null;
  }

  async _refreshMusicQueue(link) {
    const active = link?.pipeline?.activeWriter;
    if (!active?.musicArtwork) return;
    try { await updateMusicQueue(active.musicArtwork, link.pipeline.enqueue, active.control.signal); }
    catch (error) { this._verbose(`music queue artwork update skipped: ${error.message}`); }
  }

  async toggleMusicMode(desiredEnabled, expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed. Try again.' };
      if (desiredEnabled !== undefined && typeof desiredEnabled !== 'boolean') return { ok: false, message: 'Enabled must be a boolean.' };
      const enabled = desiredEnabled === undefined ? !this.musicMode : desiredEnabled;
      if (enabled === this.musicMode) return { ok: true, enabled, restarted: false };
      if (enabled && !workerDashboardUrl(this.config.dashboardBaseUrl,
        this.config.dashboardRandomCodes ? this.config.dashboardAccessCode : this.config.workerId || this.config.defaultWorkerId || 'primary')) {
        return { ok: false, message: 'Set STREAM_DASHBOARD_BASE_URL to the public dashboard URL before enabling Music Mode.' };
      }
      this.musicMode = enabled;
      const link = this.voiceLink;
      const pipeline = link?.pipeline;
      if (enabled && pipeline) {
        for (let i = pipeline.enqueue.length - 1; i >= 0; i--) {
          if (pipeline.enqueue[i].isFiller && pipeline.enqueue[i].title === 'buffer') pipeline.enqueue.splice(i, 1);
        }
      }
      const active = pipeline?.activeWriter;
      if (active && !link.paused) {
        const replacement = active.isFiller ? this._placeholder(link)
          : this._reopenSession(link, active, { offsetSec: active.isLive ? 0 : this.positionOf(active) });
        pipeline.enqueue.unshift(replacement);
        this._cancelPiece(active);
        if (!pipeline.writerTask) this._pump(link, await this.preparePlayback(await this._video()));
      }
      this.playerPresence?.sync();
      return { ok: true, enabled, restarted: !!active };
    });
  }

  async reorderQueue(ids, expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed.' };
      const queue = this.voiceLink?.pipeline?.enqueue;
      if (!queue || !Array.isArray(ids)) return { ok: false, message: 'No queue to reorder.' };
      const groups = [];
      let before = [];
      for (const piece of queue) {
        if (piece.isFiller) before.push(piece);
        else { groups.push({ piece, before }); before = []; }
      }
      const currentId = expectedVoice ? (this.voiceLink.paused ? this.voiceLink.pausedSession : this.session)?.queueId : null;
      const protectedGroup = currentId ? groups.find(group => group.piece.queueId === currentId) : null;
      const movable = protectedGroup ? groups.filter(group => group !== protectedGroup) : groups;
      const byId = new Map(movable.map(group => [group.piece.queueId, group]));
      if (ids.length !== movable.length || new Set(ids).size !== movable.length ||
          ids.some(id => !byId.has(id))) {
        return { ok: false, message: 'Queue changed; refresh and try again.' };
      }
      queue.splice(0, queue.length, ...(protectedGroup ? [...protectedGroup.before, protectedGroup.piece] : []), ...ids.flatMap(id => {
        const group = byId.get(id);
        return [...group.before, group.piece];
      }), ...before);
      await this._refreshMusicQueue(this.voiceLink);
      return { ok: true, queued: groups.length };
    });
  }

  async removeQueued(queueId, expectedVoice) {
    const result = await this.removeQueuedBatch([queueId], expectedVoice);
    return result.results[0];
  }

  async removeQueuedBatch(ids, expectedVoice) {
    return this._serialize(async () => {
      const queue = this.voiceLink?.pipeline?.enqueue;
      const scopedOut = expectedVoice && !this._matchesExpectedVoice(expectedVoice);
      const currentId = (this.voiceLink?.paused ? this.voiceLink.pausedSession : this.session)?.queueId;
      let changed = false;
      const results = ids.map(queueId => {
        if (scopedOut) return { id: queueId, ok: false, message: 'Voice destination changed.' };
        if (!queue || typeof queueId !== 'string') return { id: queueId, ok: false, message: 'No queue item to remove.' };
        if (expectedVoice && currentId === queueId) return { id: queueId, ok: false, message: 'The current item cannot be removed from the waiting queue.' };
        const index = queue.findIndex(piece => !piece.isFiller && piece.queueId === queueId);
        if (index < 0) return { id: queueId, ok: false, message: 'Queue changed; refresh and try again.' };
        const title = queue[index].title || 'video';
        let start = index;
        while (start > 0 && queue[start - 1].isFiller && queue[start - 1].title === 'buffer') start--;
        queue.splice(start, index - start + 1);
        changed = true;
        return { id: queueId, ok: true, title };
      });
      if (changed) await this._refreshMusicQueue(this.voiceLink);
      return { ok: results.every(result => result.ok), results };
    });
  }

  async clearQueue() {
    return this._serialize(async () => {
      const link = this.voiceLink;
      const queue = link?.pipeline?.enqueue;
      if (!queue) return { ok: false, message: 'No queue to clear.' };
      const activeId = (link.paused ? link.pausedSession : this.session)?.queueId;
      const kept = [];
      let precedingFiller = [];
      let cleared = 0;
      for (const piece of queue) {
        if (piece.isFiller) { precedingFiller.push(piece); continue; }
        if (piece.queueId === activeId) kept.push(...precedingFiller, piece);
        else { kept.push(...precedingFiller.filter(filler => filler.title !== 'buffer')); cleared++; }
        precedingFiller = [];
      }
      kept.push(...precedingFiller.filter(filler => filler.title !== 'buffer'));
      queue.splice(0, queue.length, ...kept);
      if (cleared) await this._refreshMusicQueue(link);
      return { ok: true, cleared };
    });
  }

  async toggleProgressOverlay() {
    return this._serialize(async () => {
      this.progressOverlay = !this.progressOverlay;
      const { link, session } = this._activeRealSession();
      const available = !!session && !session.isLive &&
        Number.isFinite(session.totalDurationSec) && session.totalDurationSec > 0;
      if (!available || link?.paused) {
        return { ok: true, enabled: this.progressOverlay, available, restarted: false };
      }
      const piece = this._reopenSession(link, session, { offsetSec: this.positionOf(session) });
      this._cancelPiece(session);
      this.session = piece;
      const p = link.pipeline;
      // The current title stays ahead of items added to the queue.
      p.enqueue.unshift(piece);
      if (!p.writerTask) {
        const videoModule = await this.preparePlayback(await this._video());
        this._pump(link, videoModule);
      }
      return { ok: true, enabled: this.progressOverlay, available, restarted: true };
    });
  }

  _matchesExpectedVoice(expected) {
    if (expected.operatorUserId) {
      const guild = this.client?.guilds?.cache?.get(expected.operatorGuildId);
      const state = guild?.voiceStates?.cache?.get(expected.operatorUserId);
      const channel = guild?.channels?.cache?.get(expected.operatorChannelId);
      const member = guild?.members?.cache?.get(expected.operatorUserId) || state?.member;
      const worker = guild?.members?.me || guild?.members?.cache?.get(this.client?.user?.id);
      if (guild?.available === false ||
          (expected.operatorMustBePresent !== false && state?.channelId !== expected.operatorChannelId) ||
          (expected.targetUserId && guild?.voiceStates?.cache?.get(expected.targetUserId)?.channelId !== expected.operatorChannelId) ||
          !canJoinChannel(channel, member) || !canJoinChannel(channel, worker)) return false;
    }
    if (expected.deadline && Date.now() >= expected.deadline) return false;
    if (expected.idle === true) return !this.voiceLink;
    return this.voiceLink && this.voiceLink.guildId === expected.guildId &&
      this.voiceLink.channelId === expected.channelId &&
      !this.voiceLink.closing && !this.voiceLink.disconnectFailed && !!this.voiceLink.streamer?.voiceConnection;
  }

  async start(args = {}) {
    const { guildId, channelId, streamUrl, videoUrl, audioUrl, isLive, totalDurationSec } = args;
    if (!guildId || !channelId) return { ok: false, message: M.STREAM_NEED_CHANNEL };
    const dash = !!(videoUrl && audioUrl);
    if (dash ? !isHttpUrl(videoUrl) || !isHttpUrl(audioUrl) : !this._validInput(streamUrl)) {
      return { ok: false, message: M.STREAM_BAD_URL };
    }
    const result = await this._serialize(async () => {
      if (args.expectedVoice && (guildId !== args.expectedVoice.guildId || channelId !== args.expectedVoice.channelId || !this._matchesExpectedVoice(args.expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };
      const channel = this.client.channels.cache.get(channelId) || await this.client.channels.fetch(channelId);
      if (!channel) return { ok: false, message: M.STREAM_NO_CHANNEL };
      const videoModule = await this.preparePlayback(await this._video());
      if (args.expectedVoice && (guildId !== args.expectedVoice.guildId || channelId !== args.expectedVoice.channelId || !this._matchesExpectedVoice(args.expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };
      const r = await this._ensureVoiceLink(guildId, channelId, videoModule);
      if (!r.ok) return r;
      const link = r.voiceLink;
      const p = this._ensurePipeline(link, videoModule);
      if (this._queuedMediaCount(link) >= this.queueLimit) {
        return { ok: false, message: 'The stream queue is full. Wait for a video to finish or use $stop.' };
      }
      const piece = this._piece(link, args);
      piece.chapters = this.musicMode ? args.chapters || null : null;
      const queued = !!p.activeWriter && !p.activeWriter.isFiller;
      // Insert a short filler buffer immediately BEFORE the new real piece
      // when a REAL piece is already active or queued (so playback is
      // "…current real → buffer → new real"). NO buffer before the first real
      // on an otherwise-idle/placeholder pipeline (a fresh join placeholder is
      // isFiller and must not count as real-ahead). The buffer is a separate
      // FIFO piece, so $skip (cancel active) lands on it, then the next real.
      const realAhead = (p.activeWriter && !p.activeWriter.isFiller) || p.enqueue.some(q => !q.isFiller);
      const bufferInserted = realAhead && !this.musicMode && this._gapFillerEnabled();
      if (bufferInserted) p.enqueue.push(this._gapFiller(link, piece));
      p.enqueue.push(piece);
      await this._refreshMusicQueue(link);
      // Only the placeholder is interruptible. Real content is always FIFO.
      if (p.activeWriter?.isFiller) this._cancelPiece(p.activeWriter);
      this._pump(link, videoModule);
      return { ok: true, session: piece, pipeline: p, chained: !!r.reused, queued, bufferInserted };
    });
    if (result.ok && !await result.pipeline.ready) return { ok: false, message: M.STREAM_PLAY_STREAM_HANG };
    return result;
  }

  // Scheduled playback replaces the active source and prepends its sources to
  // the existing queue. The persistent pipeline remains open in the same channel.
  async startScheduled({ guildId, channelId, entries, dispatchDeadline, nickname, scheduleId } = {}) {
    const expired = () => Number.isFinite(dispatchDeadline) && Date.now() >= dispatchDeadline;
    if (!Array.isArray(entries) || !entries.length) return { ok: false, message: 'No scheduled content.' };
    const result = await this._serialize(async () => {
      const channel = this.client.channels.cache.get(channelId) || await this.client.channels.fetch(channelId);
      if (!channel) return { ok: false, message: M.STREAM_NO_CHANNEL };
      const videoModule = await this.preparePlayback(await this._video());
      if (expired()) return { ok: false, message: 'Scheduled preparation deadline expired.' };
      const oldLink = this.voiceLink;
      const activeId = oldLink?.pausedSession?.queueId || oldLink?.pipeline?.activeWriter?.queueId;
      const preserved = (oldLink?.pipeline?.enqueue || []).filter(piece => piece.queueId !== activeId);
      if (this._queuedMediaCount(oldLink, preserved) + entries.length > this.queueLimit) return { ok: false, message: 'Scheduled content and existing queue exceed the stream queue limit.' };
      const moved = oldLink && (oldLink.guildId !== guildId || oldLink.channelId !== channelId);
      const r = await this._ensureVoiceLink(guildId, channelId, videoModule);
      if (!r.ok) return r;
      const link = r.voiceLink;
      const p = this._ensurePipeline(link, videoModule);
      if (expired()) return { ok: false, message: 'Scheduled preparation deadline expired.' };
      const pieces = entries.map(entry => this._piece(link, {
        ...entry, scheduledNickname: nickname || null, scheduleId: scheduleId || null, streamUrl: entry.streamUrl || null, videoUrl: entry.videoUrl || null,
        audioUrl: entry.audioUrl || null,
        contentTitle: entry.shareTvChannel ? entry.contentTitle || null : entry.contentTitle || entry.title || null,
        chapters: this.musicMode ? entry.chapters || null : null,
        isLive: entry.isLive === true, totalDurationSec: entry.totalDurationSec ?? null
      }));
      link.paused = false; link.pausedSession = null; link.pausedPositionSec = 0;
      p.enqueue.splice(0, p.enqueue.length, ...pieces,
        ...preserved.map(piece => moved ? this._copyQueuedPiece(link, piece) : piece));
      if (p.activeWriter) this._cancelPiece(p.activeWriter);
      this._pump(link, videoModule);
      await this._refreshMusicQueue(link);
      return { ok: true, pipeline: p, count: pieces.length };
    });
    if (result.ok && !await result.pipeline.ready) return { ok: false, message: M.STREAM_PLAY_STREAM_HANG };
    return result;
  }

  async startPlaylist({ guildId, channelId, entries, firstResolved, expectedVoice } = {}) {
    if (!guildId || !channelId) return { ok: false, message: M.STREAM_NEED_CHANNEL };
    if (!Array.isArray(entries) || !entries.length || !firstResolved?.available) {
      return { ok: false, message: 'The playlist has no playable entries.' };
    }
    const result = await this._serialize(async () => {
      if (expectedVoice && (guildId !== expectedVoice.guildId || channelId !== expectedVoice.channelId || !this._matchesExpectedVoice(expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };
      const channel = this.client.channels.cache.get(channelId) || await this.client.channels.fetch(channelId);
      if (!channel) return { ok: false, message: M.STREAM_NO_CHANNEL };
      const existing = this.voiceLink?.guildId === guildId && this.voiceLink?.channelId === channelId
        ? this.voiceLink.pipeline : null;
      const realAhead = (existing?.activeWriter && !existing.activeWriter.isFiller) ||
        existing?.enqueue?.some(piece => !piece.isFiller);
      const gaps = !this.musicMode && this._gapFillerEnabled()
        ? entries.length - 1 + (realAhead ? 1 : 0) : 0;
      const needed = entries.length;
      const available = Math.max(0, this.queueLimit - this._queuedMediaCount(existing ? this.voiceLink : null));
      if (needed > available) return { ok: false,
        reason: 'queue-limit',
        message: `Playlist needs ${needed} queue slots, but only ${available} are free. Increase the queue limit in admin settings or clear the queue.` };
      const videoModule = await this.preparePlayback(await this._video());
      if (expectedVoice && (guildId !== expectedVoice.guildId || channelId !== expectedVoice.channelId || !this._matchesExpectedVoice(expectedVoice))) return { ok: false, message: 'Voice destination changed. Try again.' };
      const r = await this._ensureVoiceLink(guildId, channelId, videoModule);
      if (!r.ok) return r;
      const link = r.voiceLink;
      const p = this._ensurePipeline(link, videoModule);
      const queued = !!p.activeWriter && !p.activeWriter.isFiller;
      const pieces = entries.map((entry, index) => this._piece(link, {
        sourceInput: entry.sourceInput,
        youtubeSourceHeight: index === 0 ? firstResolved.youtubeSourceHeight : undefined,
        youtubeResolvedAt: index === 0 ? firstResolved.youtubeResolvedAt : undefined,
        sourceKind: index === 0 ? firstResolved.sourceKind || firstResolved.kind : entry.sourceKind || 'youtube',
        presenceTitle: index === 0 ? firstResolved.presenceTitle ?? null : null,
        presenceDetails: index === 0 ? firstResolved.presenceDetails ?? null : null,
        contentTitle: index === 0 ? firstResolved.contentTitle || firstResolved.title : entry.title,
        streamUrl: index === 0 ? firstResolved.streamUrl || null : null,
        videoUrl: index === 0 ? firstResolved.videoUrl || null : null,
        audioUrl: index === 0 ? firstResolved.audioUrl || null : null,
        title: entry.title || (index === 0 ? firstResolved.title : null),
        thumbnail: entry.thumbnail || (index === 0 ? firstResolved.thumbnail : null),
        chapters: this.musicMode && index === 0 ? firstResolved.chapters || null : null,
        isLive: index === 0 && firstResolved.isLive === true,
        totalDurationSec: entry.totalDurationSec ?? (index === 0 ? firstResolved.totalDurationSec : null)
      }));
      for (const piece of pieces) {
        if (!this.musicMode && this._gapFillerEnabled() &&
            ((p.activeWriter && !p.activeWriter.isFiller) || p.enqueue.some(item => !item.isFiller))) {
          p.enqueue.push(this._gapFiller(link, piece));
        }
        p.enqueue.push(piece);
      }
      await this._refreshMusicQueue(link);
      if (p.activeWriter?.isFiller) this._cancelPiece(p.activeWriter);
      this._pump(link, videoModule);
      return { ok: true, pipeline: p, queued, count: pieces.length, gaps,
        chained: !!r.reused };
    });
    if (result.ok && !await result.pipeline.ready) return { ok: false, message: M.STREAM_PLAY_STREAM_HANG };
    return result;
  }

  // $skip: cancel the currently active piece and let the pump advance to the
  // next queued item. Buffers are separate filler pieces between reals, so a
  // skip of a real lands on the buffer, then the next real. If the queue goes
  // empty (nothing real and nothing buffered ahead) fall back to the join
  // placeholder so the channel never goes silent. No-op when there is nothing
  // active and nothing queued. Serialized so it can't interleave with an
  // in-flight pump iteration; the pump itself drives the transition.
  async skip(expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed. Try again.' };
      const link = this.voiceLink;
      const p = link?.pipeline;
      const active = p?.activeWriter;
      const pending = active && p.enqueue.find(item => item.queueId === active.queueId && !item.isFiller);
      const current = link?.paused ? link.pausedSession : pending || active;
      if (this.musicMode && current && !current.isFiller && !current.isLive &&
          Array.isArray(current.chapters)) {
        const position = link.paused && Number.isFinite(link.pausedPositionSec)
          ? link.pausedPositionSec : this.positionOf(current);
        const next = current.chapters.find(chapter => chapter.startSec > position);
        if (next) {
          if (link.paused) link.pausedPositionSec = next.startSec;
          else await this._seekSession(link, current, next.startSec);
          return { ok: true, noOp: false, skippedTo: next.title,
            fellBackToFiller: false, queued: p.enqueue.length };
        }
        for (let i = p.enqueue.length - 1; i >= 0; i--) {
          if (!p.enqueue[i].isFiller && p.enqueue[i].queueId === current.queueId) p.enqueue.splice(i, 1);
        }
        if (link.paused) {
          const index = p.enqueue.findIndex(item => !item.isFiller);
          const nextPiece = index >= 0 ? p.enqueue.splice(0, index + 1).at(-1) : null;
          link.pausedSession = nextPiece;
          link.pausedPositionSec = nextPiece?.startOffsetSec || 0;
          return { ok: true, noOp: false, skippedTo: nextPiece?.title || 'placeholder',
            fellBackToFiller: !nextPiece, queued: p.enqueue.length };
        }
      }
      if (!active && !(p?.enqueue && p.enqueue.length)) {
        return { ok: true, noOp: true, skippedTo: null, fellBackToFiller: false, queued: p ? p.enqueue.length : 0 };
      }
      let fellBackToFiller = false;
      if (active) {
        // A seek or mode switch may have a replacement of this same source
        // waiting at the head of the queue. Skip should leave the source,
        // not start that replacement and appear to do nothing.
        for (let i = p.enqueue.length - 1; i >= 0; i--) {
          if (!p.enqueue[i].isFiller && p.enqueue[i].queueId === active.queueId) p.enqueue.splice(i, 1);
        }
        this._cancelPiece(active);
      }
      if (p && p.enqueue.length === 0) {
        p.enqueue.push(this._placeholder(link));
        fellBackToFiller = true;
      }
      if (p && !p.writerTask) {
        const videoModule = await this.preparePlayback(await this._video());
        this._pump(link, videoModule);
      }
      const queue = (p && p.enqueue) || [];
      const nextReal = queue.find(q => !q.isFiller);
      const skippedTo = nextReal ? nextReal.title : (fellBackToFiller ? 'placeholder' : null);
      return { ok: true, noOp: false, skippedTo, fellBackToFiller, queued: p ? p.enqueue.length : 0 };
    });
  }

  // Current playback position in seconds for a piece: the starting offset
  // plus the duration of frames sent, clamped to >=0 and (when
  // the piece has a finite totalDurationSec) to <= that duration. Used by
  // scrub/pause to know where to resume from. Never throws.
  positionOf(piece) {
    if (!piece) return 0;
    const base = Number.isFinite(piece.startOffsetSec) && piece.startOffsetSec > 0 ? piece.startOffsetSec : 0;
    // A stalled encoder/source advances wall time without advancing the
    // viewer's video. Managed pieces start at zero; legacy callers without
    // a frame counter retain their wall-clock fallback.
    const elapsed = Number.isFinite(piece.playedSec) && piece.playedSec >= 0
      ? piece.playedSec
      : Math.max(0, (Date.now() - (piece.startedAt || Date.now())) / 1000);
    let pos = base + elapsed;
    if (pos < 0) pos = 0;
    if (Number.isFinite(piece.totalDurationSec) && piece.totalDurationSec > 0 && pos > piece.totalDurationSec) {
      pos = piece.totalDurationSec;
    }
    return pos;
  }

  // Re-open the CURRENT real (non-filler) content as a fresh piece at a new
  // offset. Reuses the exact same content fields (streamUrl/videoUrl/audioUrl/
  // inputFormat/durationSec/title) so the pump's dash-vs-single routing is
  // byte-for-byte unchanged — only startOffsetSec/isLive/totalDurationSec move.
  // `title` is preserved so status/notifications keep the original label.
  _reopenSession(link, piece, { offsetSec, isLive, totalDurationSec } = {}) {
    const off = Number.isFinite(offsetSec) ? Math.max(0, Math.round(offsetSec)) : (Number.isFinite(piece.startOffsetSec) ? piece.startOffsetSec : 0);
    return this._piece(link, {
      streamUrl: piece.browserPageUrl || piece.streamUrl,
      browserPageUrl: piece.browserPageUrl,
      videoUrl: piece.videoUrl,
      audioUrl: piece.audioUrl,
      sourceInput: piece.sourceInput,
      youtubeSourceHeight: piece.youtubeSourceHeight,
      youtubeResolvedAt: piece.youtubeResolvedAt,
      inputFormat: piece.inputFormat,
      durationSec: piece.durationSec,
      title: piece.title,
      sourceKind: piece.sourceKind,
      contentTitle: piece.contentTitle,
      programmeDescription: piece.programmeDescription ?? null,
      presenceTitle: piece.presenceTitle ?? null,
      presenceDetails: piece.presenceDetails ?? null,
      shareTvChannel: piece.shareTvChannel,
      shareTvMetadata: piece.shareTvMetadata,
      scheduledNickname: piece.scheduledNickname,
      scheduleId: piece.scheduleId,
      thumbnail: piece.thumbnail,
      chapters: piece.chapters,
      queueId: piece.queueId,
      startOffsetSec: off,
      isLive: isLive !== undefined ? isLive : piece.isLive,
      totalDurationSec: totalDurationSec !== undefined ? totalDurationSec : piece.totalDurationSec
    });
  }

  _copyQueuedPiece(link, piece) {
    if (piece.isFiller) {
      return this._piece(link, {
        streamUrl: piece.streamUrl,
        inputFormat: piece.inputFormat,
        durationSec: piece.durationSec,
        isFiller: true,
        title: piece.title,
        queueId: piece.queueId,
        upNext: piece.upNext
      });
    }
    return this._reopenSession(link, piece, {
      offsetSec: Number.isFinite(piece.startOffsetSec) ? piece.startOffsetSec : 0
    });
  }

  // Discord can move this account to another call without a join command.
  // discord-video-stream keeps its old channelId in that case, so its voice
  // and Go Live sockets are no longer usable. Rebuild only on the matching
  // self VOICE_STATE_UPDATE; there is no polling or media-path overhead.
  async handleVoiceStateUpdate(packet) {
    if (packet?.t !== 'VOICE_STATE_UPDATE') return { ok: true, ignored: true };
    const state = packet.d;
    if (!state || state.user_id !== this.client.user?.id) {
      return { ok: true, ignored: true };
    }

    const requested = this._requestedMove;
    if (requested && Date.now() < requested.until && state.channel_id !== requested.channelId) {
      return { ok: true, ignored: true };
    }
    if (!state.channel_id) {
      // Rebuilding Go Live deliberately clears voice before joining the new
      // channel. Its gateway ACK is not an external disconnect. It may arrive
      // while the move holds the operation queue, or after that queue drains.
      if (this._voiceMoveTarget?.guildId === state.guild_id) {
        return { ok: true, ignored: true };
      }
      const observedLink = this.voiceLink;
      return this._serialize(async () => {
        const link = this.voiceLink;
        if (!link || link !== observedLink || link.guildId !== state.guild_id) return { ok: true, ignored: true };
        await this._leaveVoiceLink(link);
        return { ok: true, disconnected: true };
      });
    }
    return this._serialize(() => this._moveVoiceLinkLocked(state.guild_id || this.voiceLink?.guildId, state.channel_id, 'external'));
  }

  async moveChannel(guildId, channelId, expectedVoice) {
    if (!guildId || !channelId) return { ok: false, message: M.STREAM_NEED_CHANNEL };
    const channel = this.client.channels.cache.get(channelId) || await this.client.channels.fetch(channelId).catch(() => null);
    if (!channel || channel.guildId && channel.guildId !== guildId ||
        channel.type != null && ![2, 13, 'GUILD_VOICE', 'GUILD_STAGE_VOICE'].includes(channel.type)) {
      return { ok: false, message: M.STREAM_NO_CHANNEL };
    }
    if (!this.voiceLink) return this.ensureChannel(guildId, channelId, expectedVoice);
    const requested = { channelId, until: Date.now() + 30000 };
    this._requestedMove = requested;
    try { return await this._serialize(async () => {
      if (expectedVoice) {
        if (!this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed.' };
        // Refresh access before replacing a healthy source connection. A failed
        // fetch is a failed move, never permission to tear down the old stream.
        let target, member;
        try {
          target = await this.client.channels.fetch(channelId, { force: true });
          const guild = target?.guild || this.client.guilds?.cache?.get(guildId);
          member = guild?.members?.fetchMe ? await guild.members.fetchMe({ force: true })
            : await guild?.members?.fetch?.({ user: this.client.user.id, force: true });
        } catch {}
        if (String(target?.guildId || target?.guild?.id || '') !== String(guildId) || !canJoinChannel(target, member)) {
          return { ok: false, message: 'Voice channel unavailable to this worker.' };
        }
        if (!this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed.' };
      }
      return this._moveVoiceLinkLocked(guildId, channelId, 'dashboard', expectedVoice);
    }); }
    finally { if (this._requestedMove === requested) this._requestedMove = null; }
  }

  async _moveVoiceLinkLocked(guildId, channelId, reason, expectedVoice) {
      const oldLink = this.voiceLink;
      if (!oldLink || oldLink.closing || oldLink.channelId === channelId && oldLink.guildId === guildId) {
        return { ok: true, ignored: true };
      }

      const oldPipeline = oldLink.pipeline;
      const active = oldPipeline?.activeWriter || null;
      const activePosition = active && !active.isFiller && !active.isLive ? this.positionOf(active) : 0;
      const queued = oldPipeline ? [...oldPipeline.enqueue] : [];
      const wasPaused = !!oldLink.paused;
      const pausedSession = oldLink.pausedSession || null;
      const pausedPosition = Number.isFinite(oldLink.pausedPositionSec)
        ? oldLink.pausedPositionSec
        : (pausedSession && !pausedSession.isLive ? this.positionOf(pausedSession) : 0);

      log('info', `voice: ${reason} move ${oldLink.channelId} -> ${channelId}; reopening Go Live session`);
      this._voiceMoveTarget = { guildId, channelId };
      try {
        const videoModule = await this.preparePlayback(await this._video());
        if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed.' };
        const joined = await this._ensureVoiceLink(guildId, channelId, videoModule);
        if (!joined.ok) return joined;
        const newLink = joined.voiceLink;

        // A voice-only join has no Go Live session to restore.
        if (!oldPipeline) return { ok: true, moved: true, voiceLink: newLink };

        const pipeline = this._ensurePipeline(newLink, videoModule);
        if (wasPaused) {
          newLink.paused = true;
          newLink.pausedAt = oldLink.pausedAt || Date.now();
          newLink.pausedPositionSec = pausedPosition;
          newLink.pausedSession = pausedSession ? this._copyQueuedPiece(newLink, pausedSession) : null;
        } else if (active) {
          pipeline.enqueue.push(active.isFiller
            ? this._copyQueuedPiece(newLink, active)
            : this._reopenSession(newLink, active, { offsetSec: active.isLive ? 0 : activePosition }));
        } else if (queued.length === 0) {
          pipeline.enqueue.push(this._placeholder(newLink));
        }
        for (const piece of queued) pipeline.enqueue.push(this._copyQueuedPiece(newLink, piece));
        if (!wasPaused) this._pump(newLink, videoModule);
        if (!await pipeline.ready) return { ok: false, message: M.STREAM_PLAY_STREAM_HANG };
        log('info', `voice: move recovery ready in ${channelId}; restored=${active?.title || (wasPaused ? pausedSession?.title : 'filler') || 'filler'} queued=${queued.length}`);
        return { ok: true, moved: true, voiceLink: newLink, pipeline };
      } finally {
        this._voiceMoveTarget = null;
      }
  }

  // Resolve the active real (non-filler) writer for the current voice link,
  // falling back to this.session when it is a real piece. Null when only a
  // filler (or nothing) is active — the "no content" case.
  _activeRealSession() {
    const link = this.voiceLink;
    const p = link?.pipeline;
    const active = p?.activeWriter;
    if (active && !active.isFiller) return { link, p, session: active };
    if (this.session && !this.session.isFiller) {
      return { link: this.session.voiceLink || link, p: (this.session.voiceLink || link)?.pipeline || p, session: this.session };
    }
    return { link, p, session: null };
  }

  // $scrub <signed duration>: advance/rewind a SEEKABLE (VOD) piece by delta
  // seconds. Reopens the piece at the new position; live streams and fillers
  // are graceful no-ops (see M.SCRUB_LIVE / SCRUB_NEED_CONTENT). Never tears
  // down the persistent go-live session or the shared muxer.
  async _seek(positionSec, relative) {
    return this._serialize(async () => {
      const { link, session } = this._activeRealSession();
      if (!link || !session || session.isFiller) return { ok: true, noOp: true, reason: 'filler' };
      if (session.isLive) return { ok: true, noOp: true, applied: false, reason: 'live' };
      let pos = relative ? this.positionOf(session) + positionSec : positionSec;
      if (pos < 0) pos = 0;
      const dur = session.totalDurationSec;
      if (Number.isFinite(dur) && dur > 0 && pos > dur) pos = dur;
      if (Number.isFinite(dur) && dur > 0 && pos >= dur) {
        // Reopening a finite source at its exact EOF cannot produce media.
        // Treat an end-of-timeline seek as finishing this item, including a
        // chaptered mix, and let the existing pump take the next queued item.
        const p = link.pipeline;
        for (let i = p.enqueue.length - 1; i >= 0; i--) {
          if (!p.enqueue[i].isFiller && p.enqueue[i].queueId === session.queueId) p.enqueue.splice(i, 1);
        }
        if (link.paused) {
          const index = p.enqueue.findIndex(item => !item.isFiller);
          const next = index >= 0 ? p.enqueue.splice(0, index + 1).at(-1) : null;
          link.pausedSession = next;
          link.pausedPositionSec = next?.startOffsetSec || 0;
        } else {
          this._cancelPiece(p.activeWriter || session);
          if (!p.enqueue.length) p.enqueue.push(this._placeholder(link));
          if (!p.writerTask) this._pump(link, await this.preparePlayback(await this._video()));
        }
        return { ok: true, applied: true, newPosSec: Math.round(dur), ended: true,
          skippedTo: (link.paused ? link.pausedSession : p.enqueue.find(item => !item.isFiller))?.title || 'placeholder' };
      }
      const piece = await this._seekSession(link, session, pos);
      return { ok: true, applied: true, newPosSec: Math.round(pos), title: piece.title };
    });
  }

  async _seekSession(link, session, positionSec) {
    const piece = this._reopenSession(link, session, { offsetSec: positionSec });
    this._cancelPiece(session);
    this.session = piece;
    this.playerPresence?.sync(true);
    const p = link.pipeline;
    // Seeking replaces the current source ahead of other queued sources.
    for (let i = p.enqueue.length - 1; i >= 0; i--) {
      if (!p.enqueue[i].isFiller && p.enqueue[i].queueId === piece.queueId) p.enqueue.splice(i, 1);
    }
    p.enqueue.unshift(piece);
    if (!p.writerTask) {
      const videoModule = await this.preparePlayback(await this._video());
      this._pump(link, videoModule);
    }
    return piece;
  }

  async scrub(deltaSec) { return this._seek(deltaSec, true); }

  async seekTo(positionSec) { return this._seek(positionSec, false); }

  // $pause: best-effort "freeze" — stop feeding the muxer (hold the last
  // frame) while keeping the go-live session + muxer OPEN and the queue held.
  // Does NOT advance the queue, NOT start grace, NOT tear down. Bounded by
  // maxPauseSec (best-effort; resume still works and reports the held duration).
  async pause(expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed. Try again.' };
      const { link, session } = this._activeRealSession();
      if (!link || !session || session.isFiller) return { ok: true, noOp: true, reason: 'filler' };
      if (link.paused) return { ok: true, noOp: true, reason: 'already-paused' };
      link.paused = true;
      link.pausedAt = Date.now();
      link.pausedSession = session;
      link.pausedPositionSec = this.positionOf(session);
      this.playerPresence?.sync();
      this._cancelPiece(session); // stops feeding; the .finally holds (no advance)
      return { ok: true, paused: true, heldSec: 0 };
    });
  }

  // $resume: re-open the paused session (VOD at the held position, LIVE at the
  // head) and restart the pump. No-op when not paused. Never tears down.
  async resume(expectedVoice) {
    return this._serialize(async () => {
      if (expectedVoice && !this._matchesExpectedVoice(expectedVoice)) return { ok: false, message: 'Voice destination changed. Try again.' };
      const link = this.voiceLink;
      if (!link) return { ok: true, noOp: true, reason: 'no-link' };
      if (!link.paused) return { ok: true, noOp: true, reason: 'not-paused' };
      const heldSec = Math.round((Date.now() - (link.pausedAt || Date.now())) / 1000);
      const pausedSession = link.pausedSession;
      link.paused = false;
      link.pausedAt = null;
      link.pausedSession = null;
      let piece = null;
      if (pausedSession && !pausedSession.isFiller) {
        const offset = pausedSession.isLive ? 0 : (Number.isFinite(link.pausedPositionSec) ? link.pausedPositionSec : 0);
        piece = this._reopenSession(link, pausedSession, { offsetSec: offset });
      } else {
        // Paused while only a filler was active: restore a placeholder so the
        // channel is not left silent.
        piece = this._placeholder(link);
      }
      link.pausedPositionSec = null;
      const p = link.pipeline;
      // Front-inject: "resume" continues the SAME stream where it paused, so it
      // plays before any backlog queued during the pause.
      p.enqueue.unshift(piece);
      if (!p.writerTask) {
        const videoModule = await this.preparePlayback(await this._video());
        this._pump(link, videoModule);
      }
      return { ok: true, resumed: true, heldSec };
    });
  }

  // $catchup: jump a LIVE piece to the live head (offset 0). For a VOD
  // (not-live) this is a graceful no-op (best-effort, no forced restart).
  // Fillers are no-ops. Reuses the same swap mechanism as scrub.
  async catchup() {
    return this._serialize(async () => {
      const { link, session } = this._activeRealSession();
      if (!link || !session || session.isFiller) return { ok: true, noOp: true, reason: 'filler' };
      if (!session.isLive) return { ok: true, applied: false, reason: 'not-live' };
      const piece = this._reopenSession(link, session, { offsetSec: 0, isLive: true });
      this._cancelPiece(session);
      this.session = piece;
      const p = link.pipeline;
      p.enqueue.push(piece);
      if (!p.writerTask) {
        const videoModule = await this.preparePlayback(await this._video());
        this._pump(link, videoModule);
      }
      return { ok: true, applied: true, title: piece.title };
    });
  }

  // Deliver the user-facing end feedback WITHOUT any channel send: the bot
  // account is restricted and can no longer send messages. The same text the
  // old channel.send(path) would have used (M.STREAM_VOD_ENDED /
  // M.STREAM_VOD_STOPPED — `clean` selects which one) is logged locally
  // (redacted) and, if TELEMETRY_WEBHOOK_URL is configured, POSTed to the
  // alert webhook (event 'stream-ended').
  // Idempotent per content piece. playStream completion is a whole-pipeline
  // event and must never be mistaken for successful content completion.
  _notifyEnded(session, clean) {
    if (!session || session.notifiedEnded) return;
    session.notifiedEnded = true;
    const text = this._sanitize(clean ? M.STREAM_VOD_ENDED(session.title) : M.STREAM_VOD_STOPPED);
    log('info', `(no-send) ${text}`);
    try {
      void this.alertSink.notify('stream-ended', text).catch(() => {});
    } catch { /* sink never throws */ }
  }

  _ffmpegCommandString(command) {
    try {
      if (command && typeof command.getCommand === 'function') {
        const parts = command.getCommand();
        if (typeof parts === 'string') return parts;
        if (Array.isArray(parts)) return parts.join(' ');
      }
      if (command && typeof command._getArguments === 'function') {
        const parts = command._getArguments();
        if (Array.isArray(parts)) return parts.join(' ');
        if (typeof parts === 'string') return parts;
      }
    } catch { /* fall through */ }
    return '(unavailable)';
  }
}

module.exports = { StreamManager, isAmbiguousPipeClose, isBenignEnd };
