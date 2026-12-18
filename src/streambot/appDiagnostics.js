'use strict';

const { randomUUID } = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');

class AppDiagnostics {
  constructor(onChange, now = Date.now) {
    this.onChange = onChange;
    this.now = now;
    this.capture = null;
    this.timer = null;
    this.previousCpu = null;
    this.previousFfmpeg = null;
  }

  get active() { return !!this.capture && this.capture.stoppedAt === null; }

  start({ durationSec = 60, sampleMs = 1000 } = {}) {
    if (!Number.isInteger(durationSec) || durationSec < 5 || durationSec > 300 || ![250, 500, 1000].includes(sampleMs)) {
      return { ok: false, message: 'Use 5–300 seconds and a sample interval of 250, 500 or 1000ms.' };
    }
    if (this.active) return { ok: false, message: 'A diagnostic capture is already running.' };
    this.capture = { id: randomUUID(), startedAt: this.now(), durationSec, sampleMs, stoppedAt: null, samples: [], events: [] };
    this.previousCpu = null;
    this.previousFfmpeg = null;
    this.timer = setTimeout(() => this.stop(), durationSec * 1000);
    this.timer.unref?.();
    this.onChange();
    return { ok: true, id: this.capture.id, startedAt: this.capture.startedAt, durationSec, sampleMs };
  }

  stop() {
    if (this.active) {
      this.capture.stoppedAt = this.now();
      clearTimeout(this.timer);
      this.timer = null;
      this.onChange();
    }
    return { ok: true, id: this.capture?.id || null, stoppedAt: this.capture?.stoppedAt || null };
  }

  record(values, context = {}, ffmpegPid) {
    if (!this.active) return;
    const at = this.now();
    const cpu = process.cpuUsage();
    const previous = this.previousCpu;
    this.previousCpu = { ...cpu, at };
    const numbers = { ...values, process_rss_bytes: process.memoryUsage.rss(),
      host_memory_free_bytes: os.freemem(), host_load_1m: os.loadavg()[0] };
    if (previous && at > previous.at) numbers.process_cpu_percent = (cpu.user + cpu.system - previous.user - previous.system) / ((at - previous.at) * 10);
    // Linux exposes the child CPU counters and resident memory without
    // spawning a monitor process. Other platforms simply omit these fields.
    if (process.platform === 'linux' && Number.isInteger(ffmpegPid) && ffmpegPid > 0) {
      try {
        const stat = fs.readFileSync(`/proc/${ffmpegPid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const ticks = Number(fields[11]) + Number(fields[12]);
        const start = fields[19];
        const prior = this.previousFfmpeg;
        if (prior?.pid === ffmpegPid && prior.start === start && at > prior.at) {
          // Linux reports process times in USER_HZ units (100 on the
          // supported Debian x86/arm worker architectures).
          numbers.ffmpeg_cpu_percent = (ticks - prior.ticks) * 1000 / (at - prior.at);
        }
        this.previousFfmpeg = { pid: ffmpegPid, start, ticks, at };
        const status = fs.readFileSync(`/proc/${ffmpegPid}/status`, 'utf8');
        const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        if (rss) numbers.ffmpeg_rss_bytes = Number(rss[1]) * 1024;
      } catch { /* child completed or procfs unavailable */ }
    }
    const metrics = Object.fromEntries(Object.entries(numbers).filter(([key, value]) => /^[a-z][a-z0-9_]*$/.test(key) && Number.isFinite(value)));
    this.capture.samples.push({ at, ...context, metrics });
    if (this.capture.samples.length > 1200) this.capture.samples.shift();
  }

  event(type, fields = {}) {
    if (!this.active) return;
    this.capture.events.push({ at: this.now(), type, ...fields });
    if (this.capture.events.length > 200) this.capture.events.shift();
  }

  read() {
    if (!this.capture) return { ok: true, active: false, samples: [], events: [] };
    return { ok: true, active: this.active, ...this.capture };
  }
}

module.exports = { AppDiagnostics };
