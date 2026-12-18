'use strict';

// Per-session telemetry: 1 Hz by default, optionally 2 or 4 Hz for diagnosis.
// Self-contained, zero-cost when stopped, unref'd so
// it never holds the process open. Captured fields only (no URLs/tokens/
// payloads):
//   el_p99_ms / el_max_ms   event-loop delay from monitorEventLoopDelay
//   outBytes_1s / _total    byte counts seen on the session output stream
//   rtcBytes_1s / _total    encoded bytes handed to a ready WebRTC transport
//   ff_alive / ff_exit      child process state (fluent ffmpegProc/process)
//   producer_buf            bytes queued before the NUT remuxer
//   pipeline_buf            bytes queued for Discord / configured capacity
//   ws_main / ws_data       last close code on the voice ws + the stream
//                           data ws ('ok' until a 'close' event lands)
const { monitorEventLoopDelay } = require('perf_hooks');

function createTelemetry(opts = {}) {
  const sampleIntervalMs = [250, 500, 1000].includes(opts.sampleIntervalMs) ? opts.sampleIntervalMs : 1000;
  const log = opts.log || ((...parts) => console.log('[streambot]', ...parts));
  const command = opts.command || null;
  const getVoiceConnection = typeof opts.getVoiceConnection === 'function' ? opts.getVoiceConnection : () => null;
  const getBufferState = typeof opts.getBufferState === 'function' ? opts.getBufferState : () => null;
  const getOutputBytes = typeof opts.getOutputBytes === 'function' ? opts.getOutputBytes : null;
  const getRtcBytes = typeof opts.getRtcBytes === 'function' ? opts.getRtcBytes : null;
  const createMonitor = opts.createMonitor || (() => {
    const m = monitorEventLoopDelay({ resolution: 20 });
    m.enable();
    return m;
  });
  const disposeMonitor = opts.disposeMonitor || ((m) => { try { m.disable(); } catch { /* ignore */ } });
  const now = opts.now || (() => performance.now());
  let progressAt = null;
  let frames = null;
  let previousFrames = null;
  let duplicatedFrames = null;
  let droppedFrames = null;
  let encoderSpeed = null;
  let progressAttached = false;
  function onProgress(progress) {
    progressAt = now();
    if (Number.isFinite(progress?.frames)) frames = progress.frames;
  }
  function onStderr(line) {
    if (typeof line !== 'string' || !/^\s*frame=\s*\d+/.test(line)) return;
    duplicatedFrames = Number(/\bdup=\s*(\d+)/.exec(line)?.[1] || 0);
    droppedFrames = Number(/\bdrop=\s*(\d+)/.exec(line)?.[1] || 0);
    encoderSpeed = Number(/\bspeed=\s*([\d.]+)x/.exec(line)?.[1] || NaN);
  }
  const defaultTimerFactory = (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return t; };
  // If a custom timerFactory is supplied (tests), the default is still used as
  // the underlying implementation — we wrap it so the contract (timer is
  // unref'd) is guaranteed regardless of what the caller returns.
  const rawTimerFactory = opts.timerFactory || defaultTimerFactory;
  const timerFactory = (fn, ms) => {
    const t = rawTimerFactory(fn, ms);
    if (t && typeof t.unref === 'function') {
      try { t.unref(); } catch { /* not a Node Timer — no-op */ }
    }
    return t;
  };

  const tagged = new WeakSet();
  const listeners = [];
  const wsState = { main: 'ok', data: 'ok' };
  let outBytesWindow = 0;
  let outBytesTotal = 0;
  let rtcBytesWindow = 0;
  let rtcBytesTotal = 0;
  let previousRtcBytes = null;
  let previousTickAt = null;
  let monitor = null;
  let interval = null;
  let stopped = false;

  function attachWsOnce(ws, key) {
    if (!ws || tagged.has(ws)) return;
    tagged.add(ws);
    try {
      const close = code => { wsState[key] = `closed:${code === undefined ? 'unknown' : code}`; };
      const error = e => { log('info', `tel: ws_${key} error: ${e && e.name}`); };
      ws.on('close', close);
      ws.on('error', error);
      listeners.push({ ws, close, error });
    } catch { /* object not an EventEmitter — skip */ }
  }

  // Re-check each tick: voiceConnection / its ws can appear late (post-join)
  // or be re-created — attach only to objects we haven't tagged yet.
  function sweepVoiceWs() {
    let vc = null;
    try { vc = getVoiceConnection(); } catch { return; }
    if (!vc) return;
    let main = null; let data = null;
    try { main = vc.ws; } catch { /* ignore */ }
    try { data = vc.streamConnection && vc.streamConnection.ws; } catch { /* ignore */ }
    attachWsOnce(main, 'main');
    attachWsOnce(data, 'data');
  }

  function ffState() {
    let child = null; let exitCode;
    try { child = command && (command.ffmpegProc || command.process); } catch { child = null; }
    try { exitCode = child ? child.exitCode : null; } catch { exitCode = null; }
    const alive = !!(child && child.exitCode === null);
    return { alive, exitCode };
  }

  function tick() {
    if (stopped) return;
    const tickAt = now();
    const elapsedMs = previousTickAt === null ? sampleIntervalMs : Math.max(1, tickAt - previousTickAt);
    previousTickAt = tickAt;
    const perSecond = count => sampleIntervalMs === 1000 ? count : Math.round(count * 1000 / elapsedMs);
    // Lazy re-sweep: voiceConnection / its ws can appear late (post-join).
    sweepVoiceWs();
    let p99 = null; let max = null;
    try {
      if (monitor && typeof monitor.percentile === 'function') {
        p99 = Math.round(monitor.percentile(99) / 1e6);
        max = Math.round(monitor.max / 1e6);
        monitor.reset?.();
      }
    } catch { /* monitor not ready */ }
    const { alive, exitCode } = ffState();
    let buffers = null;
    try { buffers = getBufferState(); } catch { buffers = null; }
    if (getOutputBytes) {
      try {
        const counts = getOutputBytes();
        if (Number.isFinite(counts?.window)) outBytesWindow = counts.window;
        if (Number.isFinite(counts?.total)) outBytesTotal = counts.total;
      } catch { /* keep the last safe counters */ }
    }
    if (getRtcBytes) {
      try {
        const current = getRtcBytes();
        if (Number.isFinite(current) && current >= 0) {
          rtcBytesWindow = previousRtcBytes === null || current < previousRtcBytes
            ? 0
            : current - previousRtcBytes;
          rtcBytesTotal = current;
          previousRtcBytes = current;
        }
      } catch { rtcBytesWindow = 0; }
    }
    const producerBytes = Number.isFinite(buffers?.producerBytes) ? buffers.producerBytes : 0;
    const pipelineBytes = Number.isFinite(buffers?.pipelineBytes) ? buffers.pipelineBytes : 0;
    const pipelineCapacityBytes = Number.isFinite(buffers?.pipelineCapacityBytes) ? buffers.pipelineCapacityBytes : 0;
    const fillPct = pipelineCapacityBytes > 0 ? Math.round(pipelineBytes * 100 / pipelineCapacityBytes) : 0;
    const frameDelta = frames === null || previousFrames === null ? 'n/a' : Math.max(0, frames - previousFrames);
    previousFrames = frames;
    const metrics = {
      event_loop_p99_ms: p99, event_loop_max_ms: max,
      output_bytes_per_second: perSecond(outBytesWindow),
      rtc_bytes_per_second: perSecond(rtcBytesWindow),
      producer_buffer_bytes: producerBytes,
      ffmpeg_frames_per_second: frameDelta === 'n/a' ? null : perSecond(frameDelta),
      ffmpeg_duplicate_frames: duplicatedFrames,
      ffmpeg_dropped_frames: droppedFrames,
      ffmpeg_speed: Number.isFinite(encoderSpeed) ? encoderSpeed : null,
      ffmpeg_alive: alive ? 1 : 0,
      ffmpeg_exit_code: exitCode,
      ffmpeg_progress_age_ms: progressAt === null ? null : Math.round(Math.max(0, now() - progressAt)),
      voice_ws_open: wsState.main === 'ok' ? 1 : 0,
      stream_ws_open: wsState.data === 'ok' ? 1 : 0
    };
    if (sampleIntervalMs < 1000) metrics.process_rss_bytes = process.memoryUsage.rss();
    let trackFields = '';
    try {
      const tracks = opts.getTrackDiagnostics?.();
      if (tracks?.video && tracks?.audio) {
        const number = value => Number.isFinite(value) ? Math.round(value) : 'n/a';
        for (const [prefix, track] of [['v', tracks.video], ['a', tracks.audio]]) {
          const metricPrefix = prefix === 'v' ? 'video' : 'audio';
          metrics[`${metricPrefix}_frames_per_second`] = perSecond(track.frames);
          metrics[`${metricPrefix}_bytes_per_second`] = perSecond(track.bytes);
          metrics[`${metricPrefix}_max_gap_ms`] = track.maxGapMs;
          metrics[`${metricPrefix}_age_ms`] = track.ageMs;
          if (sampleIntervalMs < 1000) {
            metrics[`${metricPrefix}_send_call_max_ms`] = track.sendCallMaxMs;
            metrics[`${metricPrefix}_late_max_ms`] = track.lateMaxMs;
            metrics[`${metricPrefix}_pts_step_error_max_ms`] = track.ptsStepErrorMaxMs;
            metrics[`${metricPrefix}_sync_wait_ms`] = track.syncWaitMs;
            metrics[`${metricPrefix}_rejected_frames_per_second`] = perSecond(track.rejectedFrames || 0);
            metrics[`${metricPrefix}_timestamp_resets_per_second`] = perSecond(track.timestampResets || 0);
            metrics[`${metricPrefix}_late_resets_per_second`] = perSecond(track.lateResets || 0);
          }
          trackFields += `${prefix}_frames=${number(track.frames)} ${prefix}_bytes=${number(track.bytes)} ` +
            `${prefix}_gap_ms=${number(track.maxGapMs)} ${prefix}_age_ms=${number(track.ageMs)} ` +
            `${prefix}_clock_resets=${number(track.resets)} `;
        }
        const delta = Number.isFinite(tracks.video.lastPts) && Number.isFinite(tracks.audio.lastPts)
          ? tracks.video.lastPts - tracks.audio.lastPts : null;
        metrics.av_sent_pts_ms = delta;
        metrics.video_keyframe_age_ms = tracks.video.keyAgeMs;
        trackFields += `av_sent_pts_ms=${number(delta)} v_key_age_ms=${number(tracks.video.keyAgeMs)} `;
        if (tracks.transport) {
          const t = tracks.transport;
          metrics.rtp_pacing_kbps = t.pacingKbps;
          metrics.rtcp_report_age_ms = t.reportAgeMs;
          metrics.rtcp_loss_percent = t.lossPct;
          metrics.rtcp_jitter_ms = t.jitterMs;
          metrics.rtcp_pli_per_second = perSecond(t.pli);
          metrics.rtp_playout_max_ms = t.playoutMaxMs;
          trackFields += `rtp_pacing_kbps=${number(t.pacingKbps)} rtcp_report_age_ms=${number(t.reportAgeMs)} ` +
            `rtcp_loss_pct=${Number.isFinite(t.lossPct) ? t.lossPct.toFixed(2) : 'n/a'} ` +
            `rtcp_lost_total=${number(t.lostTotal)} rtcp_jitter_ms=${number(t.jitterMs)} rtcp_pli_1s=${number(t.pli)} ` +
            `rtp_playout_max_ms=${number(t.playoutMaxMs)} `;
        }
      }
    } catch { /* diagnostics must never interrupt playback */ }
    try { opts.onMetrics?.(metrics); } catch { /* metrics must never interrupt playback */ }
    const line =
      `tel: ` +
      `el_p99_ms=${p99 === null ? 'n/a' : p99} ` +
      `el_max_ms=${max === null ? 'n/a' : max} ` +
      `outBytes_1s=${outBytesWindow} outBytes_total=${outBytesTotal} ` +
      `rtcBytes_1s=${rtcBytesWindow} rtcBytes_total=${rtcBytesTotal} ` +
      `producer_buf=${producerBytes} pipeline_buf=${pipelineBytes}/${pipelineCapacityBytes}(${fillPct}%) ` +
      `ff_alive=${alive} ff_exit=${exitCode === null ? 'not-exited' : exitCode} ` +
      `ff_frames=${frames ?? 'n/a'} ff_frames_1s=${frameDelta} ` +
      `ff_progress_age_ms=${progressAt === null ? 'n/a' : Math.round(Math.max(0, now() - progressAt))} ` +
      `ff_dup_frames=${duplicatedFrames ?? 'n/a'} ff_drop_frames=${droppedFrames ?? 'n/a'} ` +
      trackFields + `ws_main=${wsState.main} ws_data=${wsState.data}`;
    if (opts.emitLog !== false) try { log('info', line); } catch { /* logger gone */ }
    outBytesWindow = 0;
    rtcBytesWindow = 0;
  }

  function start() {
    if (interval) return; // idempotent
    stopped = false;
    previousTickAt = null;
    if (!progressAttached && typeof command?.on === 'function') {
      command.on('progress', onProgress);
      command.on('stderr', onStderr);
      progressAttached = true;
    }
    try { monitor = createMonitor(); } catch { monitor = null; }
    sweepVoiceWs();
    interval = timerFactory(tick, sampleIntervalMs);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (progressAttached) {
      command.removeListener('progress', onProgress);
      command.removeListener('stderr', onStderr);
      progressAttached = false;
    }
    if (interval) {
      try { clearInterval(interval); } catch { /* ignore */ }
      interval = null;
    }
    if (monitor) {
      disposeMonitor(monitor);
      monitor = null;
    }
    for (const { ws, close, error } of listeners.splice(0)) {
      ws.removeListener?.('close', close);
      ws.removeListener?.('error', error);
      tagged.delete(ws);
    }
  }

  return { start, stop, tick, _state: { wsState, tagged, interval: () => interval, monitor: () => monitor } };
}

module.exports = { createTelemetry };
