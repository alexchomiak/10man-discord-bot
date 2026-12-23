'use strict';

const { spawn } = require('node:child_process');

const STAGES = ['full', 'read', 'decode', 'scale', 'audio', 'video-encode'];
function benchmarkOptions(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { durationSec = 10, offsetSec = 0, stage = 'full', audioIndex = 0 } = payload;
  if (!STAGES.includes(stage) || !Number.isInteger(durationSec) || durationSec < 3 || durationSec > 15 ||
      !Number.isInteger(offsetSec) || offsetSec < 0 || offsetSec > 86400 ||
      !Number.isInteger(audioIndex) || audioIndex < 0 || audioIndex > 31) return null;
  return { durationSec, offsetSec, stage, audioIndex };
}

// Only accept an explicitly supplied Jellyfin download URL. Never accept
// arbitrary FFmpeg arguments, protocols, filenames or request headers.
function benchmarkDownloadUrl(source, itemId) {
  if (typeof source !== 'string' || source.length > 2048) return null;
  try {
    const url = new URL(source);
    const match = /\/Items\/([a-f0-9]{32})\/Download\/?$/i.exec(url.pathname);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
        !match || (itemId !== undefined && (typeof itemId !== 'string' || match[1].toLowerCase() !== itemId.replace(/-/g, '').toLowerCase())) ||
        [...url.searchParams.keys()].some(name => !/^api_?key$/i.test(name))) return null;
    return url.href;
  } catch { return null; }
}

function benchmarkArgs({ input, options, config, scaleFilter }) {
  const { durationSec, offsetSec, stage, audioIndex } = options;
  const vaapi = config.videoEncoder === 'vaapi' && config.hardwareDecode === true;
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2'];
  if (offsetSec) args.push('-ss', String(offsetSec));
  if (['decode', 'scale'].includes(stage) && vaapi) {
    args.push('-hwaccel', 'vaapi', '-hwaccel_device', config.vaapiDevice || '/dev/dri/renderD128',
      '-hwaccel_output_format', 'vaapi');
  }
  if (/^https?:\/\//i.test(input)) args.push('-thread_queue_size', '256', '-rw_timeout',
    String(Math.max(1000, Math.round((config.ffmpegReadTimeoutMs || 15000) * 1000))), '-user_agent', 'Mozilla/5.0');
  args.push('-i', input, '-t', String(durationSec));
  if (stage === 'read') {
    // Remux to a discarded pipe so the byte count measures compressed
    // input payload, independent of the selected GPU/encoder.
    args.push('-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-f', 'matroska', 'pipe:1');
  } else if (stage === 'audio') {
    args.push('-map', `0:a:${audioIndex}`, '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'libopus',
      '-b:a', `${config.streamAudioBitrate || 128}k`, '-lfe_mix_level', '1', '-f', 'null', '-');
  } else {
    args.push('-map', '0:v:0', '-an');
    if (stage === 'scale') args.push('-vf', scaleFilter);
    // The null muxer consumes wrapped hardware frames directly. Avoid
    // downloading to system memory just to measure a GPU decode/filter.
    args.push('-fps_mode', 'passthrough', '-c:v', 'wrapped_avframe', '-f', 'null', '-');
  }
  return args;
}

function runStage({ input, options, config, scaleFilter }) {
  const args = benchmarkArgs({ input, options, config, scaleFilter });
  return new Promise(resolve => {
    const started = performance.now();
    let child, timer, timedOut = false, bytes = 0, frames = 0, mediaSeconds = 0, tail = '';
    try { child = spawn(config.ffmpegPath || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve({ ok: false, message: 'FFmpeg could not start.' }); return; }
    child.stdout.on('data', chunk => { bytes += chunk.length; });
    child.stderr.on('data', chunk => {
      tail += chunk.toString();
      const lines = tail.split(/\r?\n/);
      tail = lines.pop().slice(-4096);
      for (const line of lines) {
        if (/^frame=\s*\d+$/.test(line)) frames = Number(line.slice(6));
        if (/^out_time_us=\d+$/.test(line)) mediaSeconds = Number(line.slice(12)) / 1e6;
      }
    });
    let settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const elapsedSec = (performance.now() - started) / 1000;
      const result = { stage: options.stage, durationSec: options.durationSec, elapsedSec, mediaSeconds, frames, framesPerSecond: frames / elapsedSec,
        realtimeFactor: mediaSeconds / elapsedSec, ...(options.stage === 'read' ? { bytes, megabitsPerSecond: bytes * 8 / elapsedSec / 1e6 } : {}),
        ...(options.stage === 'audio' ? { audioIndex: options.audioIndex } : {}) };
      if (timedOut || code !== 0 || mediaSeconds <= 0) {
        // Do not return raw FFmpeg stderr, which can include the download key.
        resolve({ ok: false, message: timedOut ? 'Benchmark timed out.' : 'FFmpeg stage failed.', ...result });
      } else resolve({ ok: true, ...result });
    };
    child.once('error', () => finish(null));
    child.once('close', finish);
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 40000);
    timer.unref?.();
  });
}

module.exports = { STAGES, benchmarkOptions, benchmarkDownloadUrl, benchmarkArgs, runStage };
