'use strict';

const { presenceText } = require('./streambot/presenceMetadata');

function truncateTitle(value, max = 100) {
  const text = presenceText(value);
  if (text.length <= max) return text;
  let prefix = '';
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    if (prefix.length + segment.length > max - 3) break;
    prefix += segment;
  }
  const boundary = prefix.lastIndexOf(' ');
  if (boundary >= max * 0.6) prefix = prefix.slice(0, boundary);
  return prefix.trimEnd() + '...';
}

function channelStatus(workers) {
  const playing = workers.filter(worker => worker.deriveVoiceChannelStatus && worker.status?.alive &&
    worker.status?.current && !worker.status.current.isFiller && !worker.voiceStatusDeparting);
  if (!playing.length) return null;
  if (playing.length >= 3) return `🔴 ${playing.length} streams live`;
  const names = playing.map(worker => {
    const s = worker.status;
    const title = truncateTitle(s.current.sourceKind === 'sharetv'
      ? s.current.contentTitle || s.current.title : s.current.presenceTitle || s.current.contentTitle || s.current.title || s.title) || 'Now playing';
    return s.paused ? `⏸ ${title}` : title;
  });
  if (playing.length === 2) return `📺 ${names.join(' · ')}`;
  const s = playing[0].status;
  return s.musicMode && !s.paused ? `🎵 Now playing: ${names[0]}` : s.paused ? names[0] : `📺 ${names[0]}`;
}

// The broker alone decides the desired shared status. Only one command per
// channel can be in flight, regardless of how many workers publish updates.
class VoiceChannelStatus {
  constructor(broker) {
    this.broker = broker;
    this.channels = new Map();
    this.closed = false;
  }

  sync() {
    if (this.closed) return;
    const groups = new Map();
    for (const worker of this.broker.workers.values()) {
      const status = worker.status;
      if (worker.voiceStatusDeparting && (worker.voiceStatusDeparting.channelId !== status?.channelId || worker.voiceStatusDeparting.joinedAt !== status?.voiceJoinedAt)) delete worker.voiceStatusDeparting;
      if (!status?.inChannel || !/^\d{17,20}$/.test(status.channelId || '') ||
          !/^\d{17,20}$/.test(status.guildId || '')) continue;
      const group = groups.get(status.channelId) || [];
      group.push(worker);
      groups.set(status.channelId, group);
    }
    for (const [channelId, workers] of groups) {
      if (!this.channels.has(channelId) && channelStatus(workers)) {
        this.channels.set(channelId, { channelId, guildId: workers[0].status.guildId, previous: undefined,
          last: undefined, desired: null, candidates: [], attempted: undefined, suppressed: false });
      }
    }
    for (const state of this.channels.values()) {
      const workers = (groups.get(state.channelId) || []).sort((a, b) => a.id.localeCompare(b.id));
      const candidates = workers.filter(w => Array.isArray(w.capabilities) && w.capabilities.includes('voice-channel-status') && (w.deriveVoiceChannelStatus || w.id === state.owner));
      state.desired = channelStatus(workers);
      state.candidates = candidates.sort((a, b) => Number(b.deriveVoiceChannelStatus && !b.voiceStatusDeparting) - Number(a.deriveVoiceChannelStatus && !a.voiceStatusDeparting)).map(w => w.id);
      if (!state.running) this._drive(state);
    }
  }

  _drive(state) {
    if (this.closed || state.running) return;
    const desired = state.desired;
    if (state.suppressed || desired === null && state.last === undefined) {
      if (desired === null) this.channels.delete(state.channelId);
      return;
    }
    const target = desired === null ? state.previous ?? null : desired;
    if (target === state.last) {
      if (desired === null) this.channels.delete(state.channelId);
      return;
    }
    const candidates = [...new Set([...state.candidates, state.owner].filter(Boolean))];
    // Retry on a changed desired value or when candidate membership changes.
    // A permission failure must not spam Discord every status heartbeat.
    const attempt = JSON.stringify([target, candidates]);
    if (state.attempted === attempt) return;
    state.attempted = attempt;
    state.running = this._apply(state, target, candidates).finally(() => {
      state.running = null;
      this._drive(state);
    });
  }

  async _apply(state, target, candidates) {
    for (const id of candidates) {
      if (!this.broker.getWorker(id)) continue;
      try {
        const result = await this.broker.request('apply-voice-channel-status', {
          guildId: state.guildId, channelId: state.channelId, value: target,
          ...(state.last !== undefined ? { expected: state.last } : {})
        }, id, 5000);
        if (result?.changedExternally) {
          state.suppressed = true;
          return;
        }
        if (!result?.ok) continue;
        if (state.previous === undefined) state.previous = result.previous ?? null;
        state.last = target;
        state.owner = id;
        return;
      } catch (error) {
        // An expired write can still be completing at Discord. Avoid racing it.
        if (error?.message?.includes('timed out')) {
          state.suppressed = true;
          return;
        }
      }
    }
    if (state.desired === null && target === (state.previous ?? null)) this.channels.delete(state.channelId);
  }

  async release(workerId, status) {
    // Update the aggregate before the departing account disconnects so it
    // still has permission to restore a manually set status.
    const worker = this.broker.workers.get(workerId);
    if (!worker || worker.status?.channelId !== status?.channelId || worker.status?.guildId !== status?.guildId) return;
    worker.voiceStatusDeparting = { channelId: status.channelId, joinedAt: worker.status.voiceJoinedAt };
    this.sync();
    const state = this.channels.get(status.channelId);
    while (state?.running) await state.running;
  }

  close() {
    this.closed = true;
    this.channels.clear();
  }
}

module.exports = { VoiceChannelStatus, channelStatus, truncateTitle };
