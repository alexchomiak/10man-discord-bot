'use strict';

const { Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { registerPersistentInput } = require('./demuxGuard');
const { configureVideoTransport } = require('./videoTransport');

// Same timestamp-driven sender used by discord-video-stream, kept here so a
// new normalized input can be attached without calling createStream again.
class TimedTrack extends Writable {
  constructor(send, type, options = {}) {
    super({ objectMode: true, highWaterMark: 0 });
    this.send = send;
    this.type = type;
    this.now = options.now || (() => performance.now());
    this.sleep = options.sleep || sleep;
    this.maxCatchupMs = Number.isFinite(options.maxCatchupMs) ? options.maxCatchupMs : 250;
    this.maxPtsJumpMs = Number.isFinite(options.maxPtsJumpMs) ? options.maxPtsJumpMs : 500;
    this.maxSyncWaitMs = Number.isFinite(options.maxSyncWaitMs) ? options.maxSyncWaitMs : 250;
    // One 30 fps video frame can naturally lead the next 20 ms Opus packet.
    // Treat that ordinary packet ordering as synchronized instead of pausing
    // the picture until the audio sender advances.
    this.syncToleranceMs = Number.isFinite(options.syncToleranceMs) ? options.syncToleranceMs : 50;
    this.defaultDurationMs = Number.isFinite(options.defaultDurationMs) && options.defaultDurationMs > 0
      ? options.defaultDurationMs : (type === 'video' ? 1000 / 30 : 20);
    this.pts = undefined;
    this.previousPts = undefined;
    this.previousRawPts = undefined;
    this.previousDurationMs = undefined;
    this.ptsCorrectionMs = 0;
    this.syncTrack = null;
    this.startTime = undefined;
    this.startPts = undefined;
    this.timeline = options.timeline || this;
    // Fixed-size counters only: never retain encoded packets or frame history.
    this.setDiagnostics(options.diagnostics === true);
  }

  setDiagnostics(enabled) {
    if (!enabled) { this.diagnostics = null; return; }
    this.diagnostics ??= {
      frames: 0, bytes: 0, maxGapMs: 0, resets: 0,
      sendCallMaxMs: 0, lateMaxMs: 0, ptsStepErrorMaxMs: 0,
      syncWaitMs: 0, rejectedFrames: 0, timestampResets: 0, lateResets: 0,
      lastAt: null, lastPts: null, keyAt: null
    };
  }

  takeDiagnostics() {
    const d = this.diagnostics;
    if (!d) return null;
    const now = this.now();
    const ageMs = d.lastAt === null ? null : Math.max(0, now - d.lastAt);
    const snapshot = { ...d, ageMs,
      maxGapMs: Math.max(d.maxGapMs, ageMs || 0),
      keyAgeMs: d.keyAt === null ? null : Math.max(0, now - d.keyAt) };
    d.frames = d.bytes = d.maxGapMs = d.resets = 0;
    d.sendCallMaxMs = d.lateMaxMs = d.ptsStepErrorMaxMs = d.syncWaitMs = 0;
    d.rejectedFrames = d.timestampResets = d.lateResets = 0;
    return snapshot;
  }

  async _write(packet, _encoding, callback) {
    try {
      const { data, pts, duration, timeBase } = packet;
      if (!data) return callback();
      const packetDurationMs = Number(duration) * timeBase.num * 1000 / timeBase.den;
      // RTP timestamps must advance for every encoded frame. If a demuxer
      // omits packet duration,
      // forwarding zero would make Discord display a run of frames at one RTP
      // timestamp. The output is CFR video and 20ms Opus, so use that clock
      // only when the packet duration is absent or invalid.
      const frameMs = Number.isFinite(packetDurationMs) && packetDurationMs > 0
        ? packetDurationMs : this.defaultDurationMs;
      const started = this.now();
      const rawPts = Number(pts) * timeBase.num * 1000 / timeBase.den;
      const expectedStep = this.previousDurationMs ?? frameMs;
      const ptsStep = Number.isFinite(this.previousRawPts) ? rawPts - this.previousRawPts : expectedStep;
      if (this.diagnostics && Number.isFinite(ptsStep)) {
        this.diagnostics.ptsStepErrorMaxMs = Math.max(this.diagnostics.ptsStepErrorMaxMs,
          Math.abs(ptsStep - expectedStep));
      }
      // Normalized CFR video and Opus advance RTP by packet duration. Remove
      // timestamp discontinuities from that track's scheduling clock too:
      // rebasing the shared wall clock alone leaves an audio-only or video-only
      // jump as a permanent content offset. First timestamps remain untouched,
      // preserving legitimate A/V start offsets. A common jump is removed as
      // each track reaches it, without waiting on the interleaved demux queue.
      // This compresses timestamp holes; it cannot reconstruct missing media.
      if (Number.isFinite(this.previousPts) &&
          (ptsStep < 0 || Math.abs(ptsStep - expectedStep) > this.maxPtsJumpMs)) {
        this.ptsCorrectionMs = this.previousPts + expectedStep - rawPts;
        if (this.diagnostics) { this.diagnostics.resets++; this.diagnostics.timestampResets++; }
      }
      const packetPts = rawPts + this.ptsCorrectionMs;
      this.pts = packetPts;
      this.previousPts = packetPts;
      this.previousRawPts = rawPts;
      this.previousDurationMs = frameMs;
      const other = this.syncTrack?.pts;
      let waitedForAudio = false;
      if (this.type === 'video' && !this.syncTrack?.writableEnded && Number.isFinite(other) && this.pts - other > this.syncToleranceMs) {
        let waitedMs = 0;
        while (!this.destroyed && !this.syncTrack?.writableEnded &&
          Number.isFinite(this.syncTrack?.pts) && this.pts - this.syncTrack.pts > this.syncToleranceMs &&
          waitedMs < this.maxSyncWaitMs) {
          const waitMs = Math.min(frameMs, this.maxSyncWaitMs - waitedMs);
          await this.sleep(waitMs);
          waitedMs += waitMs;
        }
        if (this.diagnostics) this.diagnostics.syncWaitMs += this.now() - started;
        // Never send video indefinitely ahead of audio. The feeder will fail
        // promptly so the manager can reopen both tracks at one VOD position.
        if (!this.destroyed && !this.syncTrack?.writableEnded &&
            Number.isFinite(this.syncTrack?.pts) && this.pts - this.syncTrack.pts > this.syncToleranceMs) {
          const error = new Error('Audio/video synchronization lost');
          error.code = 'AV_SYNC_LOST';
          throw error;
        }
        waitedForAudio = true;
      }
      const sendStarted = this.diagnostics ? this.now() : null;
      const accepted = this.send(Buffer.from(data), frameMs, packet.isKeyframe === true);
      const ended = this.now();
      if (this.diagnostics) {
        this.diagnostics.sendCallMaxMs = Math.max(this.diagnostics.sendCallMaxMs, ended - sendStarted);
        if (accepted === false) this.diagnostics.rejectedFrames++;
      }
      if (this.diagnostics && accepted !== false) {
        const d = this.diagnostics;
        if (d.lastAt !== null) d.maxGapMs = Math.max(d.maxGapMs, ended - d.lastAt);
        d.frames++;
        d.bytes += data.length;
        d.lastAt = ended;
        d.lastPts = packetPts;
        if (packet.isKeyframe === true) d.keyAt = ended;
      }
      this.timeline.startTime ??= started;
      this.timeline.startPts ??= this.pts;
      if (waitedForAudio) {
        // The sync wait delayed this frame. Start its pacing interval at the
        // actual send time; otherwise the next queued frame sends immediately
        // and live video alternates a visible pause with a two-frame burst.
        this.timeline.startTime = ended;
        this.timeline.startPts = this.pts;
        if (this.diagnostics) this.diagnostics.resets++;
        await this.sleep(frameMs);
      } else {
        const mediaElapsed = this.pts - this.timeline.startPts + frameMs;
        const wallElapsed = ended - this.timeline.startTime;
        const lateBy = wallElapsed - mediaElapsed;
        if (this.diagnostics) this.diagnostics.lateMaxMs = Math.max(this.diagnostics.lateMaxMs, lateBy);
        if (lateBy > this.maxCatchupMs) {
          if (this.diagnostics) { this.diagnostics.resets++; this.diagnostics.lateResets++; }
          // Both remote input stalls and a congested tunnel can leave this
          // sender far behind its original wall clock. Sending every delayed
          // frame with zero sleep creates an RTP burst and makes the freeze
          // worse. Rebase at the next frame and resume steady pacing.
          this.timeline.startTime = ended;
          this.timeline.startPts = this.pts;
          await this.sleep(frameMs);
        } else {
          const delay = Math.max(0, mediaElapsed - wallElapsed);
          if (delay > 0) await this.sleep(delay);
        }
      }
      callback();
    } catch (error) {
      callback(error);
    } finally {
      packet.free?.();
    }
  }
}

class PersistentTrackFeeder {
  constructor({ streamer, videoModule, width = 1920, height = 1080, frameRate = 30, bitrateKbps = 4000, videoCodec = 'H264', diagnostics = false, transportLog = null } = {}) {
    this.streamer = streamer;
    this.videoModule = videoModule;
    this.width = width;
    this.height = height;
    this.frameRate = frameRate;
    this.bitrateKbps = bitrateKbps;
    this.videoCodec = videoCodec;
    this.videoTransport = null;
    this.diagnostics = diagnostics;
    this.transportLog = transportLog;
    this.mediaObservers = new Map();
    this.connection = null;
    this.voiceAudioConnection = null;
    this.startPromise = null;
    this.startAbort = null;
    this.closed = false;
    this.active = null;
    // Encoded payload handed to a connected native WebRTC transport. The
    // generic libdatachannel PeerConnection.bytesSent() counter remains zero
    // for RTP media, so it cannot validate Go Live delivery.
    this.rtcBytesSent = 0;
  }

  async start() {
    if (this.connection) return this.connection;
    if (this.closed) throw new Error('Persistent track feeder is closed');
    if (this.startPromise) return this.startPromise;

    // Pipeline initialization and the first append happen concurrently. Both
    // call start(), so latch the handshake or they create competing Discord
    // streams and readiness can be observed on the wrong connection.
    const abort = new AbortController();
    this.startAbort = abort;
    const cancelled = new Promise((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(new Error('Persistent track feeder closed during startup')), { once: true });
    });
    const created = Promise.resolve().then(() => this.streamer.createStream()).then(connection => {
      if (this.closed || abort.signal.aborted) {
        this.streamer.stopStream?.();
        throw new Error('Persistent track feeder closed during startup');
      }
      connection.setPacketizer(this.videoCodec);
      this.connection = connection;
      this._observeMediaConnection(connection.mediaConnection, 'stream');
      this._observeMediaConnection(this.streamer.voiceConnection?.webRtcConn?.mediaConnection, 'voice');
      this._restoreVideoTransport();
      return connection;
    });
    const starting = Promise.race([created, cancelled]);
    this.startPromise = starting;
    try {
      return await starting;
    } finally {
      if (this.startPromise === starting) this.startPromise = null;
      if (this.startAbort === abort) this.startAbort = null;
    }
  }

  updateVideoQuality({ width, height, bitrateKbps, frameRate = this.frameRate }) {
    const previous = { width: this.width, height: this.height, bitrateKbps: this.bitrateKbps, frameRate: this.frameRate };
    const apply = quality => this.connection?.mediaConnection.setVideoAttributes(true, {
      width: Math.round(quality.width), height: Math.round(quality.height), fps: Math.round(quality.frameRate),
      bitrateKbps: Math.round(quality.bitrateKbps * 1.4)
    });
    try { apply({ width, height, bitrateKbps, frameRate }); }
    catch (error) {
      try { apply(previous); } catch { /* old transport may already be unavailable */ }
      throw error;
    }
    // Reconnection callbacks read these dimensions too. The transport's
    // adaptive pacer continues measuring encoded frames without an override.
    Object.assign(this, { width, height, bitrateKbps, frameRate });
  }

  _restoreVideoTransport() {
    if (this.closed || !this.connection) return;
    this.videoTransport?.dispose?.();
    this.videoTransport = configureVideoTransport(this.connection, { diagnostics: this.diagnostics });
    const media = this.connection.mediaConnection;
    media.setSpeaking(true);
    media.setVideoAttributes(true, {
      width: Math.round(this.width), height: Math.round(this.height), fps: Math.round(this.frameRate),
      bitrateKbps: Math.round(this.bitrateKbps * 1.4)
    });
  }

  _observeMediaConnection(media, kind) {
    if (!media?.on || this.mediaObservers.has(media)) return;
    // A voice wrapper may be replaced beneath a persistent stream. Keep at
    // most one observer for each role, and detach callbacks from its predecessor.
    for (const [previous, observer] of this.mediaObservers) {
      if (observer.kind !== kind) continue;
      previous.off('transport_event', observer.onEvent);
      previous.off('protocol_ready', observer.onReady);
      this.mediaObservers.delete(previous);
    }
    const onEvent = event => {
      // Only fixed lifecycle fields; never forward gateway payloads, endpoints,
      // credentials, raw ErrorEvents, or user-controlled close reasons.
      const types = ['websocket-error', 'websocket-close', 'identify', 'resume', 'resumed', 'ready', 'native-state', 'native-repair', 'native-repair-deferred', 'protocol-failure'];
      if (!types.includes(event?.type)) return;
      const fields = [kind, event.type];
      if (Number.isInteger(event.generation)) fields.push(`generation=${event.generation}`);
      if (Number.isInteger(event.code)) fields.push(`code=${event.code}`);
      if (['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'].includes(event.state)) fields.push(`state=${event.state}`);
      if (['websocket-unrecoverable', 'protocol-setup-failed', 'protocol-ack-failed', 'native-repair-exhausted', 'native-init-failed'].includes(event.reason)) fields.push(`reason=${event.reason}`);
      this.transportLog?.(fields.join(' '));
    };
    const onReady = event => {
      if (this.closed) return;
      if (kind === 'stream') this._restoreVideoTransport();
      else if (this.active?.voiceAudio && this.voiceAudioConnection?.mediaConnection === media) media.setSpeaking(true);
      this.transportLog?.(`${kind} protocol-ready generation=${Number.isInteger(event?.generation) ? event.generation : 0}`);
    };
    media.on('transport_event', onEvent);
    media.on('protocol_ready', onReady);
    this.mediaObservers.set(media, { kind, onEvent, onReady });
  }

  async append(input, signal, onVideoFrame, { syncVideoToAudio = true, voiceAudio = false } = {}) {
    if (this.closed) throw new Error('Persistent track feeder is closed');
    if (this.active) throw new Error('Concurrent track feeders are not allowed');
    const connection = await this.start();
    signal?.throwIfAborted();
    let audioConnection = connection;
    if (voiceAudio) {
      audioConnection = this.streamer.voiceConnection?.webRtcConn;
      if (!audioConnection?.ready || audioConnection === connection) {
        throw new Error('Discord voice audio connection is not ready for Music Mode');
      }
      if (this.voiceAudioConnection !== audioConnection) {
        audioConnection.setPacketizer(this.videoCodec);
        this.voiceAudioConnection = audioConnection;
        this._observeMediaConnection(audioConnection.mediaConnection, 'voice');
      }
      audioConnection.mediaConnection.setSpeaking(true);
    }
    let active = null;
    const cancel = () => {
      input.destroy();
      active?.videoSource.destroy();
      active?.audioSource.destroy();
      active?.video.destroy();
      active?.audio.destroy();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      // Our normalized NUT header already describes both tracks. Preserve the
      // opening packets instead of discarding them during format probing.
      registerPersistentInput(input);
      const media = await this.videoModule.demux(input, { format: 'nut' });
      signal?.throwIfAborted();
      if (!media.video || !media.audio) throw new Error('Content must contain normalized video and Opus audio');
      const sendVideo = (frame, ms, isKeyframe) => {
        if (!connection.ready) return false;
        connection.sendVideoFrame(frame, ms);
        this.rtcBytesSent += frame.length;
        onVideoFrame?.(ms, frame, isKeyframe);
      };
      const sendAudio = (frame, ms) => {
        if (!audioConnection.ready) return false;
        this.rtcBytesSent += frame.length;
        audioConnection.sendAudioFrame(frame, ms);
      };
      // Both live and VOD tracks share one wall/media mapping. Rebasing only one track
      // after an asymmetric stall permanently offsets it from its partner.
      // A shared clock lets both recover without waiting on demux queues.
      const timeline = {};
      const video = new TimedTrack(sendVideo, 'video', { defaultDurationMs: 1000 / this.frameRate, diagnostics: this.diagnostics, timeline });
      const audio = new TimedTrack(sendAudio, 'audio', { diagnostics: this.diagnostics, timeline });
      // The demuxer reads one interleaved stream and stops when either output
      // queue fills. On seekable VOD, waiting for an audio packet while the
      // video queue is full can prevent the demuxer from reading that audio.
      // Both tracks still pace their packets from media timestamps.
      if (syncVideoToAudio) video.syncTrack = audio;
      active = { input, video, audio, voiceAudio, videoSource: media.video.stream, audioSource: media.audio.stream };
      this.active = active;
      active.videoSource.pipe(video);
      active.audioSource.pipe(audio);
      try {
        await Promise.all([finished(video), finished(audio)]);
      } catch (error) {
        if (!signal?.aborted) {
          cancel();
          throw error;
        }
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (this.active === active) this.active = null;
      if (voiceAudio) {
        try { audioConnection.mediaConnection.setSpeaking(false); } catch { /* voice link may have closed */ }
      }
    }
  }

  setDiagnostics(enabled) {
    if (this.diagnostics === enabled) return;
    this.diagnostics = enabled;
    this.active?.video.setDiagnostics(enabled);
    this.active?.audio.setDiagnostics(enabled);
    if (this.connection) {
      this.videoTransport?.dispose?.();
      this.videoTransport = configureVideoTransport(this.connection, { diagnostics: enabled });
    }
  }

  takeDiagnostics() {
    if (!this.active || !this.diagnostics) return null;
    return { video: this.active.video.takeDiagnostics(), audio: this.active.audio.takeDiagnostics(),
      transport: this.videoTransport?.takeDiagnostics() };
  }

  interrupt() {
    this.closed = true;
    for (const [media, observer] of this.mediaObservers) {
      media.off('transport_event', observer.onEvent);
      media.off('protocol_ready', observer.onReady);
    }
    this.mediaObservers.clear();
    this.videoTransport?.dispose?.();
    this.videoTransport = null;
    this.startAbort?.abort();
    const active = this.active;
    active?.input.destroy();
    active?.videoSource.destroy();
    active?.audioSource.destroy();
    active?.video.destroy();
    active?.audio.destroy();
  }

  async close() { this.interrupt(); }
}

module.exports = { PersistentTrackFeeder, TimedTrack };
