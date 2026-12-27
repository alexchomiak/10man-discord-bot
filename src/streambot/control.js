'use strict';

const { resolveSource, jellyfinResolved } = require('./sources');
const { createJellyfinCatalog, isJellyfinId } = require('../jellyfinCatalog');
const { WorkerChannelDiscovery, canJoinChannel } = require('../workerChannels');
const { M } = require('./messages');
const { applyVoiceChannelStatus } = require('./voiceChannelStatus');
const { benchmarkDownloadUrl, benchmarkOptions } = require('./jellyfinBenchmark');

class StreamControl {
  constructor({ streamManager, config, client, sourceResolver = resolveSource, jellyfinCatalog = createJellyfinCatalog() }) {
    this.streamManager = streamManager;
    this.resolveSource = sourceResolver;
    this.jellyfinCatalog = jellyfinCatalog;
    this.config = config || {};
    this.client = client;
    this.channelDiscovery = new WorkerChannelDiscovery(client, this.config);
  }

  _result(ok, message, extra = {}) {
    return { ok, message, status: this.streamManager.status(),
      videoQuality: this.streamManager.videoQuality?.(),
      queueLimit: this.streamManager.queueLimit, queueGapSeconds: this.streamManager.queueGapSeconds,
      progressOverlay: this.streamManager.progressOverlay === true,
      musicMode: this.streamManager.musicMode === true,
      contentAwareImagePreview: this.streamManager.contentAwareImagePreview === true,
      contentSnapshotPreview: this.streamManager.contentSnapshotPreview === true,
      deriveNicknameFromContent: this.streamManager.deriveNicknameFromContent === true,
      deriveVoiceChannelStatus: this.streamManager.deriveVoiceChannelStatus === true, ...extra };
  }

  // Broker responses cross a JSON boundary. StreamManager results also carry
  // live implementation objects (voice links, FFmpeg processes, streams and
  // timers), so only copy the primitive command facts the app bot needs.
  _detail(result, fields) {
    const detail = {};
    for (const field of fields) {
      const value = result?.[field];
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) detail[field] = value;
    }
    return detail;
  }

  async _operatorChannels(payload) {
    if (!/^\d{17,20}$/.test(payload.userId || '') ||
        (payload.targetUserId !== undefined && !/^\d{17,20}$/.test(payload.targetUserId || ''))) return { ok: false, message: 'Invalid operator scope.' };
    if (payload.guildIds !== undefined && (!Array.isArray(payload.guildIds) || payload.guildIds.length > 1000 ||
        payload.guildIds.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id)))) {
      return { ok: false, message: 'Invalid server ID list.' };
    }
    // Keep the discovery cache at dashboard scope: broker voice updates publish it.
    const result = await this.channelDiscovery.list({ refresh: payload.refresh === true });
    if (!result.ok) return result;
    const requested = payload.guildIds && new Set(payload.guildIds);
    const descriptors = result.availableChannels.filter(channel => !requested || requested.has(channel.guildId));
    const guildIds = [...new Set(descriptors.map(channel => channel.guildId))];
    const members = new Map();
    let cursor = 0;
    const resolveMembers = async () => {
      while (cursor < guildIds.length) {
        const guildId = guildIds[cursor++];
        const guild = this.client?.guilds?.cache?.get(guildId);
        if (!guild || guild.available === false) continue;
        let member = guild.members?.cache?.get(payload.userId);
        if (!member && guild.members?.fetch) {
          let timer;
          try {
            member = await Promise.race([
              Promise.resolve().then(() => guild.members.fetch(payload.userId)),
              new Promise(resolve => { timer = setTimeout(() => resolve(null), 4000); timer.unref?.(); })
            ]);
          } catch { member = null; }
          finally { clearTimeout(timer); }
          // Expected-voice guards run synchronously against this same cache.
          if (member) guild.members?.cache?.set(payload.userId, member);
        }
        if (member) members.set(guildId, member);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, guildIds.length) }, resolveMembers));
    const availableChannels = descriptors.filter(descriptor => {
      const guild = this.client?.guilds?.cache?.get(descriptor.guildId);
      const channel = guild?.channels?.cache?.get(descriptor.id);
      const worker = guild?.members?.me || guild?.members?.cache?.get(this.client?.user?.id);
      return guild?.available !== false && canJoinChannel(channel, worker) && canJoinChannel(channel, members.get(descriptor.guildId));
    }).map(({ guildId, guildName, id, name, type }) => ({ guildId, guildName, id, name, type }));
    const targetChannel = payload.targetUserId && availableChannels.find(descriptor =>
      this.client?.guilds?.cache?.get(descriptor.guildId)?.voiceStates?.cache?.get(payload.targetUserId)?.channelId === descriptor.id);
    return { ok: true, availableChannels, cached: result.cached === true,
      ...(targetChannel ? { targetVoice: { guildId: targetChannel.guildId, channelId: targetChannel.id } } : {}) };
  }

  async execute(operation, payload = {}) {
    const guildId = payload.guildId || this.config.guildId;
    const channelId = payload.channelId || this.config.streamChannelId;
    switch (operation) {
      case 'diagnostics-start': return this.streamManager.appDiagnostics.start(payload);
      case 'diagnostics-stop': return this.streamManager.appDiagnostics.stop();
      case 'diagnostics-read': return this.streamManager.appDiagnostics.read();
      case 'diagnostics-benchmark': {
        if (!benchmarkOptions(payload)) return { ok: false, message: 'Invalid benchmark options.' };
        if (payload.source !== undefined) {
          const source = benchmarkDownloadUrl(payload.source, payload.itemId);
          if (!source) return { ok: false, message: 'Provide a valid Jellyfin download URL.' };
          return this.streamManager.benchmarkJellyfin(source, payload);
        }
        if (!isJellyfinId(payload.itemId) || !this.jellyfinCatalog.enabled) return { ok: false, message: 'Provide a Jellyfin movie or episode ID.' };
        const item = await this.jellyfinCatalog.item(payload.itemId);
        if (!['Movie', 'Episode'].includes(item.type)) return { ok: false, message: 'Select a playable item.' };
        return this.streamManager.benchmarkJellyfin(this.jellyfinCatalog.downloadUrl(item.id), payload);
      }
      case 'ping': return this._result(true, M.PONG);
      case 'list-channels': return this.channelDiscovery.list(payload);
      case 'operator-channels': return this._operatorChannels(payload);
      case 'operator-voice': {
        if (!/^\d{17,20}$/.test(payload.userId || '') || !Array.isArray(payload.guildIds) || !payload.guildIds.length) return { ok: false, message: 'Invalid operator scope.' };
        const dashboardGuilds = new Set(this.config.dashboardServerIds || []);
        for (const guildId of payload.guildIds) {
          if (dashboardGuilds.size && !dashboardGuilds.has(guildId)) continue;
          const guild = this.client?.guilds?.cache?.get(guildId);
          const state = guild?.voiceStates?.cache?.get(payload.userId);
          const channelId = state?.channelId;
          const channel = guild?.channels?.cache?.get(channelId);
          const member = guild?.members?.cache?.get(payload.userId) || state?.member;
          const worker = guild?.members?.me || guild?.members?.cache?.get(this.client?.user?.id);
          if (guild?.available !== false && channelId && canJoinChannel(channel, worker) && canJoinChannel(channel, member)) {
            return { ok: true, guildId, channelId };
          }
        }
        return { ok: false, message: 'Operator voice channel unavailable.' };
      }

      case 'resolve-channel': {
        const targetGuildId = String(payload.guildId || '');
        const targetChannelId = String(payload.channelId || '');
        if (!/^\d{17,20}$/.test(targetGuildId) || !/^\d{17,20}$/.test(targetChannelId)) {
          return { ok: false, message: 'Invalid server or channel ID.' };
        }
        const guild = this.client?.guilds?.cache?.get(targetGuildId)
          || await this.client?.guilds?.fetch(targetGuildId).catch(() => null);
        if (!guild) return { ok: false, message: 'Server unavailable to this worker.' };
        const channel = guild.channels?.cache?.get(targetChannelId)
          || await guild.channels?.fetch(targetChannelId).catch(() => null);
        const member = guild.members?.me || guild.members?.cache?.get(this.client?.user?.id)
          || await Promise.resolve(guild.members?.fetchMe?.() || guild.members?.fetch?.(this.client?.user?.id)).catch(() => null);
        if (!canJoinChannel(channel, member) || String(channel.guildId || channel.guild?.id || targetGuildId) !== targetGuildId ||
            ![2, 13, 'GUILD_VOICE', 'GUILD_STAGE_VOICE'].includes(channel.type)) {
          return { ok: false, message: 'Voice channel unavailable to this worker.' };
        }
        return { ok: true, guildId: targetGuildId, guildName: guild.name,
          channelId: targetChannelId, channelName: channel.name, channelType: channel.type };
      }
      case 'set-video-quality': {
        const r = await this.streamManager.setVideoQuality(payload);
        return this._result(r.ok, r.message || 'Video quality updated.', { detail: this._detail(r, ['restarted']) });
      }
      case 'set-queue-gap': {
        const r = await this.streamManager.setQueueGap(payload.seconds);
        return this._result(r.ok, r.message || `Between-video interval set to ${r.seconds} seconds.`, { detail: this._detail(r, ['seconds']) });
      }
      case 'set-queue-limit': {
        const r = this.streamManager.setQueueLimit(payload.limit);
        return this._result(r.ok, r.message || `Queue limit set to ${r.limit}.`, { detail: this._detail(r, ['limit']) });
      }
      case 'set-content-preview': {
        if (typeof payload.enabled !== 'boolean') return this._result(false, 'Enabled must be a boolean.');
        if (payload.snapshotEnabled !== undefined && typeof payload.snapshotEnabled !== 'boolean') return this._result(false, 'Snapshot enabled must be a boolean.');
        if (payload.enabled && payload.snapshotEnabled) return this._result(false, 'Preview modes are mutually exclusive.');
        const r = this.streamManager.setContentPreview(payload.enabled, payload.snapshotEnabled);
        return this._result(r.ok === true, r.message || 'Preview mode updated.', { detail: { enabled: r.enabled, snapshotEnabled: r.snapshotEnabled } });
      }
      case 'apply-voice-channel-status': return applyVoiceChannelStatus(this.client, payload);
      case 'set-voice-channel-status': {
        if (typeof payload.enabled !== 'boolean') return this._result(false, 'Enabled must be a boolean.');
        const r = this.streamManager.setVoiceChannelStatus(payload.enabled);
        return this._result(true, `Voice channel status ${r.enabled ? 'on' : 'off'}.`);
      }
      case 'set-content-nickname': {
        if (typeof payload.enabled !== 'boolean') return this._result(false, 'Enabled must be a boolean.');
        const r = this.streamManager.setContentNickname(payload.enabled);
        return this._result(true, `Derive nickname from content ${r.enabled ? 'on' : 'off'}.`, { detail: { enabled: r.enabled } });
      }
      case 'toggle-music-mode': {
        if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') return this._result(false, 'Enabled must be a boolean.');
        const r = await this.streamManager.toggleMusicMode(payload.enabled, payload.expectedVoice);
        return this._result(r.ok === true, r.message || `Music Mode ${r.enabled ? 'on' : 'off'}.`, {
          detail: this._detail(r, ['enabled', 'restarted'])
        });
      }
      case 'toggle-overlay': {
        const r = await this.streamManager.toggleProgressOverlay();
        const state = r.enabled ? 'on' : 'off';
        const note = r.enabled && r.available === false
          ? ' It will appear on a VOD with a known duration.' : '';
        return this._result(r.ok === true, `Progress overlay ${state}.${note}`, {
          detail: this._detail(r, ['enabled', 'available', 'restarted'])
        });
      }
      case 'status': {
        const status = this.streamManager.status();
        return { ok: true, message: status ? M.STREAM_STATUS(status) : M.STREAM_NOTHING, status,
          videoQuality: this.streamManager.videoQuality?.(),
      queueLimit: this.streamManager.queueLimit, queueGapSeconds: this.streamManager.queueGapSeconds,
          progressOverlay: this.streamManager.progressOverlay === true,
          musicMode: this.streamManager.musicMode === true,
          contentAwareImagePreview: this.streamManager.contentAwareImagePreview === true,
          contentSnapshotPreview: this.streamManager.contentSnapshotPreview === true,
          deriveNicknameFromContent: this.streamManager.deriveNicknameFromContent === true,
          deriveVoiceChannelStatus: this.streamManager.deriveVoiceChannelStatus === true };
      }
      case 'reorder': {
        const r = await this.streamManager.reorderQueue(payload.ids, payload.expectedVoice);
        return this._result(r.ok === true, r.message || 'Queue reordered.');
      }
      case 'remove-queued': {
        const r = await this.streamManager.removeQueued(payload.queueId, payload.expectedVoice);
        return this._result(r.ok === true, r.ok ? `Removed ${r.title} from the queue.` : r.message);
      }
      case 'clear-queue': {
        const r = await this.streamManager.clearQueue();
        return this._result(r.ok === true, r.ok
          ? `Cleared ${r.cleared} queued ${r.cleared === 1 ? 'item' : 'items'}.` : r.message);
      }
      case 'move': {
        if (!guildId || !channelId) return this._result(false, M.STREAM_NEED_CHANNEL);
        const r = await this.streamManager.moveChannel(guildId, channelId, payload.expectedVoice);
        return this._result(r.ok === true, r.ok ? `Moved to voice channel ${channelId}.` : (r.message || M.STREAM_JOIN_FAILED));
      }
      case 'set-global-name': {
        const name = String(payload.name || '').trim();
        if (name.length < 1 || name.length > 32) return this._result(false, 'Display name must be 1–32 characters.');
        if (typeof this.client?.user?.setGlobalName !== 'function') {
          return this._result(false, 'This account cannot change its global display name.');
        }
        try {
          await this.client.user.setGlobalName(name);
          return this._result(true, `Global display name changed to ${name}.`);
        } catch (error) {
          return this._result(false, `Global display name change failed: ${error?.message || 'Discord rejected it.'}`);
        }
      }
      case 'join': {
        if (!guildId || !channelId) return this._result(false, M.STREAM_NEED_CHANNEL);
        const r = await this.streamManager.ensureChannel(guildId, channelId, payload.expectedVoice);
        return this._result(r?.ok === true, r?.ok ? (r.fillerStarted ? M.JOINED_FILLER(channelId) : M.JOINED(channelId)) : (r?.message || M.STREAM_JOIN_FAILED), {
          detail: this._detail(r, ['reused', 'fillerStarted'])
        });
      }
      case 'stop': {
        const left = await this.streamManager.stop(payload.expectedVoice);
        return this._result(left !== false, left === false ? M.STREAM_LEAVE_FAILED : M.STREAM_STOPPED);
      }
      case 'skip': {
        const r = await this.streamManager.skip(payload.expectedVoice);
        const message = !r?.ok ? M.STREAM_START_FAILED : r.noOp ? M.SKIP_NONE : r.fellBackToFiller ? M.SKIP_FILLER : M.SKIP_NEXT(r.skippedTo);
        return this._result(r?.ok === true, message, { detail: this._detail(r, ['noOp', 'skippedTo', 'fellBackToFiller', 'queued']) });
      }
      case 'pause': {
        const r = await this.streamManager.pause(payload.expectedVoice);
        return this._result(r?.ok === true, !r?.ok ? M.STREAM_START_FAILED : r.noOp ? M.PAUSE_NEED_CONTENT : M.PAUSED, { detail: this._detail(r, ['noOp', 'positionSec']) });
      }
      case 'resume': {
        const r = await this.streamManager.resume(payload.expectedVoice);
        return this._result(r?.ok === true, !r?.ok ? M.STREAM_START_FAILED : r.noOp ? M.RESUME_NEED_CONTENT : M.RESUMED, { detail: this._detail(r, ['noOp', 'positionSec']) });
      }
      case 'catchup': {
        const r = await this.streamManager.catchup();
        const message = !r?.ok ? M.STREAM_START_FAILED : r.noOp ? M.CATCHUP_NEED_CONTENT : r.applied === false ? M.CATCHUP_NOT_LIVE : M.CAUGHTUP;
        return this._result(r?.ok === true, message, { detail: this._detail(r, ['noOp', 'applied', 'newPosSec']) });
      }
      case 'scrub': {
        const deltaSec = Number(payload.deltaSec);
        if (!Number.isFinite(deltaSec) || deltaSec === 0) return this._result(false, M.SCRUB_USAGE);
        const r = await this.streamManager.scrub(deltaSec);
        const message = !r?.ok ? M.STREAM_START_FAILED : r.noOp ? (r.reason === 'live' ? M.SCRUB_LIVE : M.SCRUB_NEED_CONTENT) : M.SCRUB_APPLIED(r.newPosSec);
        return this._result(r?.ok === true, message, { detail: this._detail(r, ['noOp', 'reason', 'newPosSec']) });
      }
      case 'seek': {
        const positionSec = Number(payload.positionSec);
        if (!Number.isFinite(positionSec) || positionSec < 0) return this._result(false, 'Invalid seek position.');
        const r = await this.streamManager.seekTo(positionSec);
        const message = !r?.ok ? M.STREAM_START_FAILED : r.noOp
          ? (r.reason === 'live' ? M.SCRUB_LIVE : M.SCRUB_NEED_CONTENT) : M.SCRUB_APPLIED(r.newPosSec);
        return this._result(r?.ok === true, message, { detail: this._detail(r, ['noOp', 'reason', 'newPosSec']) });
      }
      case 'scheduled-play': {
        if (!guildId || !channelId || !Array.isArray(payload.sources) || !payload.sources.length || payload.sources.length > 100) return this._result(false, 'Invalid scheduled playback.');
        const sourceConfig = { ...(this.streamManager.config || this.config), musicMode: this.streamManager.musicMode === true };
        const entries = [];
        const deadline = Number(payload.dispatchDeadline);
        const expired = () => Number.isFinite(deadline) && Date.now() >= deadline;
        for (const input of payload.sources) {
          if (expired()) return this._result(false, 'Scheduled preparation deadline expired; content was not interrupted.');
          let isPlaylist = false;
          try { const url = new URL(input); isPlaylist = /(?:^|\.)(?:youtube\.com|youtu\.be)$/i.test(url.hostname) && url.searchParams.has('list'); } catch {}
          if (entries.length && !isPlaylist) {
            entries.push({ sourceInput: input });
            continue;
          }
          const resolved = await this.resolveSource(input, sourceConfig);
          if (!resolved?.available) return this._result(false, resolved?.note || M.SOURCE_UNRECOGNIZED);
          if (resolved.kind === 'youtube-playlist') {
            if (entries.length) { entries.push(...resolved.entries.map(entry => ({ ...entry, sourceKind: 'youtube' }))); continue; }
            const first = await this.resolveSource(resolved.entries[0].sourceInput, sourceConfig);
            if (!first?.available) return this._result(false, first?.note || 'Playlist unavailable.');
            entries.push({ ...first, sourceInput: resolved.entries[0].sourceInput, sourceKind: first.sourceKind || first.kind });
            entries.push(...resolved.entries.slice(1).map(entry => ({ ...entry, sourceKind: 'youtube' })));
          } else entries.push({ ...resolved, sourceInput: input, sourceKind: resolved.sourceKind || resolved.kind });
          if (entries.length > (this.config.streamQueueLimit || 100)) return this._result(false, 'Scheduled sources exceed the stream queue limit.');
        }
        if (expired()) return this._result(false, 'Scheduled preparation deadline expired; content was not interrupted.');
        const r = await this.streamManager.startScheduled({ guildId, channelId, entries, dispatchDeadline: deadline, nickname: payload.nickname || null, scheduleId: payload.scheduleId });
        return this._result(r?.ok === true, r?.ok ? 'Scheduled content started.' : r?.message || M.STREAM_START_FAILED);
      }
      case 'queue-list': {
        if (!payload.expectedVoice || !this.streamManager._matchesExpectedVoice(payload.expectedVoice)) return this._result(false, 'Voice destination changed.');
        return this._result(true, 'Queue read.');
      }
      case 'remove-queued-batch': {
        if (!Array.isArray(payload.ids) || !payload.ids.length || payload.ids.length > 100 ||
            payload.ids.some(id => typeof id !== 'string') || !payload.expectedVoice) return this._result(false, 'Invalid queue items.');
        const result = await this.streamManager.removeQueuedBatch(payload.ids, payload.expectedVoice);
        return this._result(result.ok, 'Queue removal processed.', { results: result.results });
      }
      case 'play-batch': {
        if (!Array.isArray(payload.sources) || !payload.sources.length || payload.sources.length > 10 ||
            payload.sources.some(source => typeof source === 'string'
              ? !source.trim() || source.length > 2048
              : !isJellyfinId(source?.itemId)) ||
            !payload.expectedVoice || !Number.isFinite(payload.deadline)) return this._result(false, 'Invalid batch.');
        const results = [];
        let expectedVoice = { ...payload.expectedVoice, deadline: payload.deadline };
        let scopedOut = false;
        for (let index = 0; index < payload.sources.length; index++) {
          if (scopedOut || !this.streamManager._matchesExpectedVoice(expectedVoice)) {
            scopedOut = true;
            results.push({ index, ok: false, processed: false });
            continue;
          }
          let result;
          const source = payload.sources[index];
          try {
            result = typeof source === 'string'
              ? await this.execute('play', { ...payload, source, expectedVoice })
              : await this.execute('queue-jellyfin', { ...payload, itemId: source.itemId, expectedVoice });
          }
          catch { result = { ok: false }; }
          results.push({ index, ok: result.ok, queued: result.detail?.queued === true,
            ...(!result.ok ? { error: 'Source could not be queued.' } : {}) });
          if (result.ok) expectedVoice = { ...expectedVoice, idle: false, guildId, channelId, deadline: payload.deadline };
        }
        return this._result(results.length === payload.sources.length && results.every(result => result.ok), 'Batch processed.', { results });
      }
      case 'queue-jellyfin': {
        if (!this.jellyfinCatalog.enabled) return this._result(false, 'Jellyfin is not configured on this worker.');
        if (!isJellyfinId(payload.itemId) ||
            !guildId || !channelId || !payload.expectedVoice ||
            (payload.deadline !== undefined && !Number.isFinite(payload.deadline))) return this._result(false, 'Invalid Jellyfin queue request.');
        const expectedVoice = { ...payload.expectedVoice,
          ...(payload.deadline !== undefined ? { deadline: payload.deadline } : {}) };
        if (expectedVoice.guildId !== guildId || expectedVoice.channelId !== channelId ||
            !this.streamManager._matchesExpectedVoice(expectedVoice)) return this._result(false, 'Voice destination changed.');
        let items;
        try {
          const item = await this.jellyfinCatalog.item(payload.itemId);
          items = item.type === 'Season' ? await this.jellyfinCatalog.episodes(item.id, item)
            : item.type === 'Playlist' ? await this.jellyfinCatalog.playlistItems(item.id) : [item];
        } catch (error) {
          const message = error?.code === 'JELLYFIN_ITEM_NOT_FOUND' ? 'Jellyfin item was not found in the configured library.'
            : error?.code === 'JELLYFIN_DEPENDENCY' && error.reason === 'authentication' ? 'Jellyfin rejected the worker’s API credentials.'
              : 'The worker could not read this item from Jellyfin.';
          return this._result(false, message, { detail: { reason: 'jellyfin-lookup' } });
        }
        if (!items.length || items.some(entry => !['Movie', 'Episode', 'Video', 'MusicVideo', 'Audio'].includes(entry.type))) {
          return this._result(false, 'This library selection is empty or contains unsupported items.');
        }
        if (!this.streamManager.musicMode && items.some(entry => entry.type === 'Audio')) {
          return this._result(false, 'Switch to music mode to queue audio tracks.');
        }
        try {
          const entries = items.map(entry => ({ sourceInput: `jellyfin:${entry.id}`, sourceKind: 'jellyfin',
            title: entry.title, totalDurationSec: entry.durationSec }));
          const first = jellyfinResolved(items[0], this.jellyfinCatalog);
          const r = await this.streamManager.startPlaylist({ guildId, channelId, entries, firstResolved: first, expectedVoice });
          return this._result(r.ok === true, r.ok ? `Queued ${r.count} Jellyfin item${r.count === 1 ? '' : 's'}.` : r.message,
            { detail: this._detail(r, ['count', 'queued', 'chained', 'gaps', 'reason']) });
        } catch { return this._result(false, 'Jellyfin item could not be queued.'); }
      }
      case 'play': {
        if (!guildId || !channelId) return this._result(false, M.STREAM_NEED_CHANNEL);
        const input = String(payload.source || '').trim();
        if (!input) return this._result(false, M.STREAM_USAGE);
        const sourceConfig = { ...(this.streamManager.config || this.config), musicMode: this.streamManager.musicMode === true };
        const resolved = await this.resolveSource(input, sourceConfig);
        if (!resolved?.available) return this._result(false, resolved?.note || M.SOURCE_UNRECOGNIZED);
        if (resolved.kind === 'youtube-playlist') {
          const first = await this.resolveSource(resolved.entries[0].sourceInput, sourceConfig);
          if (!first?.available) return this._result(false, first?.note || 'The first playlist video is unavailable.');
          const r = await this.streamManager.startPlaylist({ guildId, channelId,
            entries: resolved.entries, firstResolved: first, expectedVoice: payload.expectedVoice });
          return this._result(r.ok === true,
            r.ok ? `Queued ${r.count} videos from ${resolved.title || 'the YouTube playlist'}.` : r.message,
            { detail: this._detail(r, ['count', 'queued', 'chained', 'gaps']),
              source: { kind: resolved.kind, label: resolved.title || input } });
        }
        const label = resolved.kind === 'sharetv' && resolved.channel
          ? resolved.channel
          : (resolved.title || resolved.streamUrl || resolved.videoUrl || input);
        const r = await this.streamManager.start({
          guildId, channelId,
          sourceInput: input,
          expectedVoice: payload.expectedVoice,
          youtubeSourceHeight: resolved.youtubeSourceHeight,
          youtubeResolvedAt: resolved.youtubeResolvedAt,
          browserPageUrl: resolved.browserPageUrl || null,
          streamUrl: resolved.streamUrl || null,
          videoUrl: resolved.videoUrl || null,
          audioUrl: resolved.audioUrl || null,
          title: resolved.title || null,
          sourceKind: resolved.sourceKind || resolved.kind,
          contentTitle: resolved.shareTvChannel ? resolved.contentTitle || null : resolved.contentTitle || resolved.title || null,
          programmeDescription: resolved.programmeDescription ?? null,
          presenceTitle: resolved.presenceTitle ?? null,
          presenceDetails: resolved.presenceDetails ?? null,
          shareTvChannel: resolved.shareTvChannel === true,
          shareTvMetadata: resolved.shareTvMetadata === true,
          thumbnail: resolved.thumbnail || null,
          chapters: resolved.chapters || null,
          startOffsetSec: resolved.startOffsetSec || null,
          isLive: resolved.isLive === true,
          totalDurationSec: resolved.totalDurationSec ?? null
        });
        const message = !r?.ok ? (r?.message || M.STREAM_START_FAILED) : r.queued ? M.STREAM_QUEUED(label) : r.chained ? M.CHAINED(label) : M.SOURCE_PASSTHROUGH(resolved.kind, label);
        return this._result(r?.ok === true, message, {
          detail: this._detail(r, ['queued', 'chained', 'bufferInserted']),
          source: { kind: resolved.kind, label }
        });
      }
      default: return this._result(false, `Unknown stream operation: ${operation}`);
    }
  }
}

module.exports = { StreamControl };
