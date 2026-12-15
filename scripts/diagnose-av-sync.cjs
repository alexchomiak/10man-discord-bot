#!/usr/bin/env node
'use strict';

// Opt-in localhost experiment. It never opens a Discord account or changes bot state.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { Transform } = require('node:stream');
const { chromium } = require('playwright-core');
const rtc = require('@lng2004/node-datachannel');
const { PersistentTrackFeeder } = require('../src/streambot/persistentTrackFeeder');
const { ensureTrackerInstalled } = require('../src/streambot/demuxGuard');

const args = process.argv.slice(2);
function option(name, fallback) {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : args[at + 1];
}
if (args.includes('--help')) {
  console.log(`Usage: node scripts/diagnose-av-sync.cjs [options]
  --grouping none|shared       Common SDP MSID (default none)
  --cname empty|shared         SDP + native RTCP CNAME (default empty)
  --stall-ms 0                Pause video before its 121st frame (0..2000)
  --append-count 1            Sequential actual feeder.append calls (1..4)
  --sync live|vod             Live video-to-audio sync (default live)
  --duration 12               Seconds per fixture, integer 6..60
  --output /tmp/result.json   Save complete machine-readable observations
  --chrome /path/to/chrome    Override installed Chrome executable
Requires Node >=22.4, installed FFmpeg, Chrome and existing npm dependencies.
Generates 1080p30 H264/Opus white flashes/clicks; uses the installed adaptive
video pacer and production PersistentTrackFeeder.append. No Discord credentials.
Audio presentation is estimated from AudioContext output timestamps; video
presentation uses requestVideoFrameCallback. Results are observations, not an
assertion about Discord's receiver or HEVC/VAAPI. Negative pair deltas mean
estimated audio presentation precedes video. Pairing assumes nearest 1Hz pulse.`);
  process.exit(0);
}
const settings = {
  grouping: option('grouping', 'none'), cname: option('cname', 'empty'),
  stallMs: Number(option('stall-ms', 0)), appendCount: Number(option('append-count', 1)),
  duration: Number(option('duration', 12)), sync: option('sync', 'live')
};
if (!['live', 'vod'].includes(settings.sync) || !['none', 'shared'].includes(settings.grouping) || !['empty', 'shared'].includes(settings.cname) ||
    !Number.isInteger(settings.duration) || settings.duration < 6 || settings.duration > 60 ||
    !Number.isInteger(settings.appendCount) || settings.appendCount < 1 || settings.appendCount > 4 ||
    !Number.isFinite(settings.stallMs) || settings.stallMs < 0 || settings.stallMs > 2000) {
  throw new Error('Invalid options; use --help');
}
if (typeof Promise.withResolvers !== 'function') throw new Error('Run with Node >=22.4');

async function installReceiver(page) {
  await page.evaluate(() => {
    window.observations = { flashes: [], clicks: [], stats: [], negotiation: {} };
    window.receiver = new RTCPeerConnection({ iceServers: [] });
    const stream = new MediaStream();
    const video = document.createElement('video');
    Object.assign(video, { autoplay: true, muted: true, width: 320, height: 180, srcObject: stream });
    document.body.append(video);
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let bright = false;
    const frame = (_now, meta) => {
      ctx.drawImage(video, 0, 0, 320, 180);
      const px = ctx.getImageData(160, 90, 1, 1).data;
      const white = px[0] > 235 && px[1] > 235 && px[2] > 235;
      if (white && !bright) observations.flashes.push({ observedMs: performance.now(), presentationMs: meta.presentationTime, mediaTime: meta.mediaTime });
      bright = white;
      video.requestVideoFrameCallback(frame);
    };
    video.requestVideoFrameCallback(frame);
    receiver.onicecandidate = event => {
      if (event.candidate) window.sendCandidate(event.candidate.candidate, event.candidate.sdpMid);
    };
    receiver.ontrack = event => {
      stream.addTrack(event.track);
      if (event.track.kind !== 'audio') return;
      const context = new AudioContext({ sampleRate: 48000 });
      context.resume();
      const source = context.createMediaStreamSource(new MediaStream([event.track]));
      // Small blocks permit content detection independently of RTP timestamps.
      // ScriptProcessor is deprecated but available in installed Chrome without
      // hosting a secure AudioWorklet origin. Its scheduling remains a limitation.
      const node = context.createScriptProcessor(256, 2, 2);
      let active = false, last = -10000;
      node.onaudioprocess = event => {
        const data = event.inputBuffer.getChannelData(0);
        let first = -1;
        for (let i = 0; i < data.length; i++) if (Math.abs(data[i]) > 0.1) { first = i; break; }
        const high = first >= 0;
        if (high && !active && performance.now() - last > 200) {
          last = performance.now();
          const output = context.getOutputTimestamp();
          observations.clicks.push({ observedMs: last,
            presentationMs: output.performanceTime + (event.playbackTime + first / context.sampleRate - output.contextTime) * 1000,
            playbackTime: event.playbackTime, baseLatency: context.baseLatency, outputLatency: context.outputLatency });
        }
        active = high;
      };
      source.connect(node); node.connect(context.destination);
    };
    window.acceptOffer = async (sdp, type) => {
      await receiver.setRemoteDescription({ sdp, type });
      const answer = await receiver.createAnswer();
      await receiver.setLocalDescription(answer);
      const relevant = text => text.split('\r\n').filter(line => /extmap|msid|cname/.test(line));
      observations.negotiation = { offer: relevant(sdp), answer: relevant(answer.sdp) };
      await window.sendAnswer(answer.sdp, answer.type);
    };
  });
}

async function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-av-sync-'));
  let browser, peer, feeder;
  try {
    const fixture = path.join(directory, 'flash-click.nut');
    const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      "testsrc2=s=1920x1080:r=30,drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,1),0.1)'",
      '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,1)\\,0.03)\\,0.7*sin(2*PI*1000*t)\\,0):s=48000',
      '-t', String(settings.duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-bf', '0', '-g', '30', '-b:v', '4M', '-maxrate', '6M', '-bufsize', '8M', '-pix_fmt', 'yuv420p',
      '-c:a', 'libopus', '-ac', '2', '-f', 'nut', '-y', fixture], { encoding: 'utf8', timeout: 30000 });
    if (result.error || result.status !== 0) throw new Error(`FFmpeg fixture failed: ${result.error || result.stderr}`);
    const chrome = option('chrome', null);
    browser = await chromium.launch({ ...(chrome ? { executablePath: chrome } : { channel: 'chrome' }), headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'] });
    const page = await browser.newPage();
    peer = new rtc.PeerConnection('local-av-diagnostic', { iceServers: [], bindAddress: '127.0.0.1' });
    await page.exposeFunction('sendAnswer', (sdp, type) => peer.setRemoteDescription(sdp, type));
    await page.exposeFunction('sendCandidate', (candidate, mid) => peer.addRemoteCandidate(candidate, mid));
    await installReceiver(page);
    let signalingError;
    peer.onLocalDescription((sdp, type) => {
      // Chrome rejects a bare SSRC line; Discord has its own SDP negotiation.
      const valid = sdp.replace(/^a=ssrc:\d+\r?\n/gm, '');
      page.evaluate(({ sdp, type }) => window.acceptOffer(sdp, type), { sdp: valid, type }).catch(error => { signalingError = error; });
    });
    peer.onLocalCandidate((candidate, mid) => {
      page.evaluate(({ candidate, mid }) => receiver.addIceCandidate({ candidate, sdpMid: mid }), { candidate, mid })
        .catch(error => { signalingError = error; });
    });
    const libraryDist = path.dirname(require.resolve('@dank074/discord-video-stream'));
    const { BitrateCalculator } = await import(path.join(libraryDist, 'client/voice/BitrateCalculator.js'));
    const calculator = new BitrateCalculator();
    const tracks = {};
    const cname = settings.cname === 'shared' ? 'local-av-diagnostic' : '';
    for (const [kind, mid, ssrc, rate, payload] of [['audio', '0', 1111, 48000, 120], ['video', '1', 2222, 90000, 101]]) {
      const definition = kind === 'audio' ? new rtc.Audio(mid, 'SendOnly') : new rtc.Video(mid, 'SendOnly');
      if (kind === 'audio') definition.addOpusCodec(payload);
      else {
        definition.addH264Codec(payload);
        definition.parseSdpLine('a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay');
      }
      if (settings.grouping === 'shared') definition.addSSRC(ssrc, cname, 'fixture-stream', `fixture-${kind}`);
      else definition.addSSRC(ssrc, cname);
      const track = peer.addTrack(definition);
      const config = new rtc.RtpPacketizationConfig(ssrc, cname, payload, rate);
      Object.assign(config, { playoutDelayId: 5, playoutDelayMin: 0, playoutDelayMax: kind === 'audio' ? 1 : 10 });
      const packetizer = kind === 'audio' ? new rtc.RtpPacketizer(config) : new rtc.H264RtpPacketizer('StartSequence', config);
      packetizer.addToChain(new rtc.RtcpSrReporter(config));
      packetizer.addToChain(new rtc.RtcpNackResponder());
      const pacer = kind === 'video' ? new rtc.PacingHandler(10000000, 2) : null;
      if (pacer) packetizer.addToChain(pacer);
      track.setMediaHandler(packetizer);
      tracks[kind] = { track, config, rate, pacer };
    }
    peer.setLocalDescription();
    for (let i = 0; i < 200 && peer.state() !== 'connected' && !signalingError; i++) await sleep(50);
    if (signalingError) throw signalingError;
    if (peer.state() !== 'connected') throw new Error(`Local native peer failed to connect: ${peer.state()}`);

    await ensureTrackerInstalled();
    const { demux } = await import(path.join(libraryDist, 'media/LibavDemuxer.js'));
    const sent = { audio: 0, video: 0 }, sender = {}, transitions = [];
    let videoCount = 0;
    const videoModule = { demux: async (...args) => {
      const media = await demux(...args);
      if (settings.stallMs) {
        const delayed = new Transform({ objectMode: true, highWaterMark: 1,
          transform(packet, _encoding, callback) {
            if (videoCount++ === 120) sleep(settings.stallMs).then(() => callback(null, packet), callback);
            else callback(null, packet);
          } });
        media.video.stream.on('error', error => delayed.destroy(error));
        media.video.stream = media.video.stream.pipe(delayed);
      }
      return media;
    } };
    feeder = new PersistentTrackFeeder({ videoModule });
    const send = (kind, data, ms) => {
      const { track, config, rate, pacer } = tracks[kind];
      if (pacer) pacer.setBitrate(Math.max(1000000, calculator.addSample(data.length) * 1.25));
      const pts = feeder.active?.[kind]?.pts;
      sender[kind].firstPtsMs ??= pts;
      sender[kind].lastPtsMs = pts;
      sent[kind]++;
      track.sendMessageBinary(data);
      config.timestamp += Math.round(ms * rate / 1000);
    };
    // Bypass only Discord account/handshake setup. append(), demux registration,
    // per-source TimedTrack creation and live synchronization run unchanged.
    feeder.connection = { get ready() { return peer.state() === 'connected'; },
      sendAudioFrame: (data, ms) => send('audio', data, ms),
      sendVideoFrame: (data, ms) => send('video', data, ms) };
    const abort = new AbortController();
    const deadlineMs = settings.duration * settings.appendCount * 1000 + settings.stallMs + 20000;
    const deadline = setTimeout(() => { abort.abort(new Error('Diagnostic playback deadline exceeded')); feeder.interrupt(); }, deadlineMs);
    try {
      for (let index = 0; index < settings.appendCount; index++) {
        for (const kind of ['audio', 'video']) sender[kind] = { initialRtp: tracks[kind].config.timestamp, firstPtsMs: null, lastPtsMs: null };
        const startedMs = await page.evaluate(() => performance.now());
        await feeder.append(fs.createReadStream(fixture), abort.signal, null, { syncVideoToAudio: settings.sync === 'live' });
        abort.signal.throwIfAborted();
        transitions.push({ index, startedMs, endedMs: await page.evaluate(() => performance.now()), sender: structuredClone(sender) });
      }
    } finally { clearTimeout(deadline); }
    await sleep(1500);
    const observations = await page.evaluate(async () => {
      for (const stat of (await receiver.getStats()).values()) if (stat.type === 'inbound-rtp') observations.stats.push(stat);
      return observations;
    });
    if (observations.flashes.length < 2 || observations.clicks.length < 2) {
      throw new Error('Receiver did not detect enough decoded flashes/clicks; this run cannot measure A/V timing');
    }
    const pairs = observations.flashes.map((flash, index) => {
      const click = observations.clicks.reduce((best, candidate) => !best ||
        Math.abs(candidate.presentationMs - flash.presentationMs) < Math.abs(best.presentationMs - flash.presentationMs) ? candidate : best, null);
      return { flashIndex: index, clickIndex: observations.clicks.indexOf(click), videoMs: flash.presentationMs, audioMs: click?.presentationMs ?? null,
        audioMinusVideoMs: click ? click.presentationMs - flash.presentationMs : null };
    });
    const report = { settings, versions: { node: process.version, chrome: browser.version(), native: rtc.getLibraryVersion() },
      sent, transitions, pairs, observations,
      limitations: ['Local H264 software fixture; not Discord relay/receiver or production HEVC VAAPI.',
        'Audio timestamps estimate AudioContext output timing; ScriptProcessor callback/device scheduling adds uncertainty.',
        'Video timestamp is compositor submission, not physical display scanout.',
        'Nearest 1Hz pulse pairing is ambiguous beyond 500ms skew or missing pulses; inspect raw arrays.',
        'Common local MediaStream is used for monitoring, while SDP grouping is controlled independently.'] };
    const output = option('output', null);
    if (output) fs.writeFileSync(path.resolve(output), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ settings, versions: report.versions, sent, transitions, pairs,
      receiver: observations.stats.map(stat => ({ kind: stat.kind, packetsLost: stat.packetsLost,
        framesDecoded: stat.framesDecoded, framesDropped: stat.framesDropped, freezeCount: stat.freezeCount,
        jitterBufferMeanMs: stat.jitterBufferDelay / stat.jitterBufferEmittedCount * 1000 })),
      negotiation: observations.negotiation, output: output ? path.resolve(output) : null }, null, 2));
  } finally {
    feeder?.interrupt();
    peer?.close();
    await browser?.close();
    rtc.cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
