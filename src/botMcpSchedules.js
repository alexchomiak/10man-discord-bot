'use strict';
const { getShareTvScheduleHint } = require('./streambot/sources');
const { PartyError } = require('./partyManager');
const { isJellyfinId } = require('./jellyfinCatalog');
const { display } = require('./botMcpContent');
const ID = /^\d{17,20}$/;
function createScheduleTools({ broker, schedules, allowedGuildIds = [], scheduleGuildId = allowedGuildIds?.[0], listWorkerChannels, canUseChannel, currentVoice, voiceGuard, lobbyId, jellyfin, content, shareTvBase, shareTvApiKey, shareTvCatalogPath, fetchImpl = fetch }) {
  const resolve = (value, principal) => content ? content.resolve(value, principal) : value.trim();
  const allowed = new Set(allowedGuildIds || []);
  const inScope = id => allowedGuildIds === null || allowed.has(id);
  const guild = id => { if (!ID.test(id || '') || !inScope(id)) throw new Error('Server is outside MCP access.'); };
  const tool = (name, description, properties, required, handler, readOnly = false) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: true }, handler
  });
  const text = { type: 'string', minLength: 1, maxLength: 2048 };
  const permitted = async (guildId, channelId, workerId, requestContext) => inScope(guildId) && (!lobbyId || channelId !== lobbyId) &&
    (!canUseChannel || await canUseChannel(channelId, guildId, workerId, requestContext));
  async function filterDestinations(values, channelId) {
    const result = [];
    for (const value of values) {
      if (await permitted(value.guildId, channelId(value))) result.push(value);
    }
    return result;
  }
  const worker = id => {
    const value = broker.getWorker(id);
    if (!value) throw new PartyError('Worker is offline.');
    return value;
  };
  async function activePlayback(args, operation, extra = {}, allowIdle = false) {
    worker(args.workerId);
    const requestContext = {};
    if (operation === 'join' && args.targetUserId !== undefined && (!ID.test(args.targetUserId) || args.guildId || args.channelId)) throw new PartyError('Provide targetUserId alone, or an explicit guildId and channelId.');
    if (operation === 'join' && !args.guildId && !args.channelId && currentVoice) args = { ...args, ...await currentVoice(args.workerId, requestContext, args.targetUserId) };
    guild(args.guildId);
    if (!ID.test(args.channelId || '')) throw new PartyError('Provide a valid voice channel ID.');
    if (!await permitted(args.guildId, args.channelId, args.workerId, requestContext)) throw new PartyError('Voice destination is unavailable.');
    const current = worker(args.workerId);
    const capability = operation === 'queue-jellyfin' ? operation
      : ['play-batch', 'queue-list', 'reorder', 'remove-queued-batch'].includes(operation) ? 'scoped-queue-management'
        : ['play', 'toggle-music-mode'].includes(operation) ? 'scoped-playback' : 'scoped-stream-control';
    if (!current.capabilities?.includes(capability)) throw new PartyError(operation === 'queue-jellyfin' && !args.source ? 'Jellyfin is unavailable on this worker.' : 'Rebuild this worker before using MCP playback controls.');
    const joiningIdle = (operation === 'join' || allowIdle) && !current.status?.inChannel && current.status?.alive !== true;
    if (joiningIdle && !current.capabilities?.includes('scoped-stream-control')) throw new PartyError('Rebuild this worker before using MCP playback controls.');
    const moving = operation === 'join' && !joiningIdle && current.status?.alive && current.status?.inChannel &&
      (current.status.guildId !== args.guildId || current.status.channelId !== args.channelId);
    if (moving && (!inScope(current.status.guildId))) throw new PartyError('Current voice destination is unavailable.');
    if (moving && current.capabilities?.includes('operator-channels') && !await permitted(current.status.guildId, current.status.channelId, args.workerId, requestContext)) throw new PartyError('Current voice destination is unavailable.');
    if (moving && !current.capabilities?.includes('scoped-move')) throw new PartyError('Rebuild this worker before moving it.');
    if (!moving && !joiningIdle && (!current.status?.alive || !current.status.inChannel ||
        current.status.guildId !== args.guildId || current.status.channelId !== args.channelId)) {
      throw new PartyError('The worker must already be active in the selected voice channel.');
    }
    const operatorGuard = voiceGuard ? await voiceGuard(args.workerId, args.guildId, args.channelId, requestContext) : {};
    if ((operation === 'join' || joiningIdle) && !operatorGuard.operatorUserId && !current.availableChannels?.some(channel => channel.guildId === args.guildId && channel.id === args.channelId)) throw new PartyError('Worker cannot access that voice destination.');
    const result = await broker.request(moving ? 'move' : operation, {
      ...extra, ...(['play-batch', 'queue-jellyfin'].includes(operation) ? { deadline: Date.now() + Math.max(1000, (broker.requestTimeoutMs || 60000) - 2000) } : {}), guildId: args.guildId, channelId: args.channelId,
      expectedVoice: { ...operatorGuard, ...(joiningIdle ? { idle: true, guildId: args.guildId, channelId: args.channelId } : moving ? { guildId: current.status.guildId, channelId: current.status.channelId } : { guildId: args.guildId, channelId: args.channelId }) }, requestedBy: 'mcp'
    }, args.workerId);
    if (operation === 'queue-list' && result?.ok) {
      if (result.status?.guildId !== args.guildId || result.status?.channelId !== args.channelId) throw new PartyError('Voice destination changed.');
      const items = (result.status.queue || []).filter(item => !item.isFiller);
      const offset = Number(args.offset || 0), limit = Number(args.limit || 50);
      return { total: items.length, offset, items: items.slice(offset, offset + limit).map(item => ({
        id: item.id || item.queueId, title: /^https?:/i.test(item.title || '') ? 'Media item' : display(item.title, 300) || 'Media item',
        durationSec: item.durationSec ?? null
      })) };
    }
    if (operation === 'reorder' && result?.ok !== true && result?.message === 'Queue changed; refresh and try again.') return { ok: false, error: 'Queue changed; refresh queue-list and try again.' };
    if (operation === 'remove-queued-batch') return { ok: result?.ok === true, results: (result?.results || []).map(item => ({ id: item.id, ok: item.ok === true })) };
    if (operation === 'play-batch') return { ok: result?.ok === true, results: (result?.results || result?.detail?.results || []).map(item => ({ index: item.index, ok: item.ok === true, ...(item.processed === false ? { processed: false } : {}) })) };
    if (operation === 'queue-jellyfin' && args.source) return result?.ok
      ? { ok: true, accepted: true, queued: result.detail?.queued === true }
      : { ok: false, accepted: false, queued: false, error: 'Worker rejected the operation. Check its active voice destination and configuration.' };
    if (operation === 'queue-jellyfin' && result?.ok) return { ok: true, count: result.detail?.count ?? 1 };
    if (operation === 'queue-jellyfin') return { ok: false, error: result?.detail?.reason === 'queue-limit'
      ? 'This selection exceeds the worker’s remaining queue capacity.' : result?.detail?.reason === 'jellyfin-lookup'
        ? 'The worker could not read this item from the configured Jellyfin library.'
        : 'Jellyfin queueing failed. Check the item, voice destination, and remaining queue capacity.' };
    return { ok: result?.ok === true, ...(operation === 'join' && result?.ok ? { guildId: args.guildId, channelId: args.channelId } : {}), ...(result?.detail?.noOp === true ? { noOp: true } : {}),
      ...(operation === 'play' ? { accepted: result?.ok === true, queued: result?.detail?.queued === true } : operation === 'toggle-music-mode' ? { enabled: result?.musicMode === true } : {}),
      ...(!result?.ok ? { error: 'Worker rejected the operation. Check its active voice destination and configuration.' } : {}) };
  }
  async function readJellyfin(method, value) {
    if (!jellyfin?.enabled) throw new PartyError('Jellyfin browsing is unavailable.');
    try { return await jellyfin[method](value); }
    catch { throw new PartyError('Jellyfin could not return the requested items.'); }
  }
  const jellyfinId = { type: 'string', minLength: 32, maxLength: 36 };
  return [
    ...['join', 'pause', 'resume', 'skip', 'stop'].map(operation => tool(operation,
      operation === 'join' ? 'Join or switch to an eligible voice destination. Omit guildId/channelId to join the configured operator’s current voice channel, or provide targetUserId to join a friend by exact Discord user ID.' :
        operation === 'stop' ? 'Stop playback and leave the selected active voice channel.' :
          operation + ' playback on the selected active worker.',
      { workerId: text, guildId: text, channelId: text, ...(operation === 'join' ? { targetUserId: text } : {}) }, operation === 'join' ? ['workerId'] : ['workerId', 'guildId', 'channelId'],
      args => activePlayback(args, operation))),
    ...['play', 'queue'].map(command => tool(command,
      command === 'play' ? 'Play exactly one of source or sources (ordered array, max 10), joining an idle worker if needed.' : 'Queue exactly one of source or sources (ordered array, max 10) on an already joined worker.',
      { workerId: text, guildId: text, channelId: text, source: text,
        sources: { type: 'array', items: text, minItems: 1, maxItems: 10 } },
      ['workerId', 'guildId', 'channelId'], async (args, principal) => {
        if ((args.source !== undefined) === (args.sources !== undefined)) throw new PartyError('Provide source or sources, exclusively.');
        if (args.sources !== undefined) {
          if (!Array.isArray(args.sources) || !args.sources.length || args.sources.length > 10 || args.sources.some(value => typeof value !== 'string' || !value.trim() || value.length > 2048)) throw new PartyError('Provide 1–10 media sources.');
          return activePlayback(args, 'play-batch', { sources: args.sources.map(value => resolve(value, principal)) }, command === 'play');
        }
        if (typeof args.source !== 'string' || !args.source.trim() || args.source.length > 2048) throw new PartyError('Enter a media URL or ShareTV slug.');
        const source = resolve(args.source, principal);
        if (typeof source === 'object') return activePlayback(args, 'queue-jellyfin', source, command === 'play');
        return activePlayback(args, 'play', { source }, command === 'play');
      })),
    tool('queue-list', 'Read-only: list waiting queue IDs and titles. offset and limit are decimal strings, default 0 and 50; maximum limit 100.',
      { workerId: text, guildId: text, channelId: text, offset: { type: 'string', pattern: '^\\d{1,4}$' }, limit: { type: 'string', pattern: '^\\d{1,3}$' } },
      ['workerId', 'guildId', 'channelId'], args => {
        if (Number(args.limit || 50) < 1 || Number(args.limit || 50) > 100) throw new PartyError('Limit must be 1–100.');
        return activePlayback(args, 'queue-list');
      }, true),
    tool('queue-reorder', 'Reorder the waiting queue using the complete exact ID list from queue-list.',
      { workerId: text, guildId: text, channelId: text, ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 }, maxItems: 1000, uniqueItems: true } },
      ['workerId', 'guildId', 'channelId', 'ids'], args => activePlayback(args, 'reorder', { ids: args.ids })),
    tool('queue-remove', 'Remove selected waiting queue items using ids returned by queue-list (max 100).',
      { workerId: text, guildId: text, channelId: text, ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 }, minItems: 1, maxItems: 100, uniqueItems: true } },
      ['workerId', 'guildId', 'channelId', 'ids'], args => activePlayback(args, 'remove-queued-batch', { ids: args.ids })),
    tool('set-music-mode', 'Set music mode explicitly on an already joined worker. Switching modes can briefly buffer current playback.', {
      workerId: text, guildId: text, channelId: text, enabled: { type: 'boolean' }
    }, ['workerId', 'guildId', 'channelId', 'enabled'], async args => {
      if (typeof args.enabled !== 'boolean') throw new PartyError('Enabled must be a boolean.');
      return activePlayback(args, 'toggle-music-mode', { enabled: args.enabled });
    }),
    tool('jellyfin-search', 'Find Jellyfin movies, TV series, or episodes by query, list seasons by seriesId, or list episodes by seasonId.', {
      query: { type: 'string', minLength: 2, maxLength: 120 }, seriesId: jellyfinId, seasonId: jellyfinId
    }, [], async args => {
      const keys = ['query', 'seriesId', 'seasonId'].filter(key => args[key] !== undefined);
      const [key] = keys;
      const value = args[key]?.trim();
      if (keys.length !== 1 || (key === 'query' ? value.length < 2 : !isJellyfinId(value))) {
        throw new PartyError('Provide exactly one Jellyfin search query, series ID, or season ID.');
      }
      return { items: await readJellyfin(key === 'query' ? 'search' : key === 'seriesId' ? 'seasons' : 'episodes', value) };
    }, true),
    tool('queue-jellyfin', 'Queue a Jellyfin movie, episode, or whole season on a joined worker. Use itemId, or an exact movie title or series title plus seasonNumber.', {
      workerId: text, guildId: text, channelId: text, itemId: jellyfinId,
      title: { type: 'string', minLength: 2, maxLength: 120 }, seasonNumber: { type: 'string', pattern: '^\\d{1,4}$' }
    }, ['workerId'], async args => {
      if (!jellyfin?.enabled) throw new PartyError('Jellyfin browsing is unavailable.');
      if ((args.itemId === undefined) === (args.title === undefined) || (args.itemId && (args.seasonNumber !== undefined || !isJellyfinId(args.itemId)))) {
        throw new PartyError('Provide a Jellyfin item ID, or an exact title with a season number for a series.');
      }
      const current = worker(args.workerId);
      if (!current.capabilities?.includes('queue-jellyfin')) throw new PartyError('Jellyfin is unavailable on this worker.');
      if (!args.guildId && !args.channelId && current.status?.inChannel) {
        args = { ...args, guildId: current.status.guildId, channelId: current.status.channelId };
      }
      let itemId = args.itemId;
      if (!itemId) {
        const title = args.title.trim();
        if (title.length < 2) throw new PartyError('Enter a Jellyfin title.');
        const type = args.seasonNumber === undefined ? 'Movie' : 'Series';
        const matching = (await readJellyfin('search', title)).filter(item => item.type === type && item.title.toLowerCase() === title.toLowerCase());
        if (matching.length !== 1) throw new PartyError('Jellyfin did not return a unique exact title. Search the library and use the item ID.');
        if (type === 'Movie') itemId = matching[0].id;
        else {
          const seasons = (await readJellyfin('seasons', matching[0].id)).filter(item => item.seasonNumber === Number(args.seasonNumber));
          if (seasons.length !== 1) throw new PartyError('Jellyfin did not return a unique matching season. Browse the series and use the season ID.');
          itemId = seasons[0].id;
        }
      }
      return activePlayback(args, 'queue-jellyfin', { itemId });
    }),
    tool('stream-workers', 'List streaming workers and permitted voice destinations. Optional refresh reloads worker discovery.', { workerId: text, refresh: { type: 'boolean' } }, [], async (args = {}) => ({
      workers: await Promise.all((args.workerId ? [worker(args.workerId)] : broker.listWorkers()).map(async value => {
        const requestContext = {};
        const discovered = listWorkerChannels ? await listWorkerChannels(value.id, requestContext, args.refresh === true) : null;
        const channels = [];
        for (const channel of discovered || value.availableChannels || []) {
          if (discovered ? inScope(channel.guildId) && (!lobbyId || channel.id !== lobbyId) : await permitted(channel.guildId, channel.id, value.id, requestContext)) channels.push({ id: channel.id, name: channel.name, guildId: channel.guildId, guildName: channel.guildName });
        }
        return { id: value.id,
          supportsScheduling: value.capabilities?.includes('scheduled-play') === true,
          inVoice: value.status?.inChannel === true,
          musicMode: value.musicMode === true,
          supportsPlaybackControl: value.capabilities?.includes('scoped-playback') === true,
          supportsStreamControl: value.capabilities?.includes('scoped-stream-control') === true,
          supportsQueueManagement: value.capabilities?.includes('scoped-queue-management') === true,
          supportsJellyfin: jellyfin?.enabled === true && value.capabilities?.includes('queue-jellyfin') === true,
          currentChannel: value.status?.inChannel && await permitted(value.status.guildId, value.status.channelId, value.id, requestContext)
            ? { guildId: value.status.guildId, channelId: value.status.channelId } : null,
          channels };
      }))
    }), true),
    tool('stream-schedules', 'List scheduled streams for a worker in permitted servers.', { workerId: text }, ['workerId'],
      async args => ({ schedules: (await filterDestinations(schedules.list(args.workerId).filter(job => job.guildId === scheduleGuildId), job => job.channelId))
        .map(({ id, workerId, guildId, channelId, channelName, startAt, status }) =>
          ({ id, workerId, guildId, channelId, channelName, startAt, status })) }), true),
    tool('schedule-stream', 'Schedule ShareTV shares to interrupt playback at a future ISO timestamp with timezone. Choose an explicit worker and accessible voice destination.', {
      workerId: text, guildId: text, channelId: text, startAt: text, nickname: text,
      sources: { type: 'array', items: text, minItems: 1, maxItems: 100 }
    }, ['workerId', 'guildId', 'channelId', 'startAt', 'sources'], async args => {
      guild(args.guildId);
      if (args.guildId !== scheduleGuildId) throw new Error('Scheduling is limited to the configured home server.');
      if (!await permitted(args.guildId, args.channelId)) throw new Error('Voice destination is unavailable.');
      const current = worker(args.workerId);
      if (!current.capabilities?.includes('scheduled-play')) throw new Error('Worker does not support scheduling.');
      if (!current.availableChannels?.some(channel => channel.guildId === args.guildId && channel.id === args.channelId)) throw new Error('Worker cannot access that voice destination.');
      if (!shareTvBase) throw new PartyError('ShareTV is not configured.');
      const base = new URL(shareTvBase);
      for (const source of args.sources) {
        if (/^[A-Za-z0-9_-]{1,200}$/.test(source)) continue;
        let url;
        try { url = new URL(source); } catch { /* handled below */ }
        if (!url || url.origin !== base.origin || url.username || url.password || url.search || url.hash ||
            !/^\/s\/[A-Za-z0-9_-]{1,200}\/?$/.test(url.pathname)) {
          throw new PartyError('Use a share link or slug from the configured ShareTV server.');
        }
      }
      return { schedule: await schedules.add(args.workerId, args) };
    }),
    tool('cancel-stream-schedule', 'Cancel a pending scheduled stream.', { workerId: text, scheduleId: text }, ['workerId', 'scheduleId'], async args => {
      const job = schedules.list(args.workerId).find(value => value.id === args.scheduleId);
      if (!job) throw new Error('Schedule not found.');
      guild(job.guildId);
      if (job.guildId !== scheduleGuildId) throw new Error('Scheduling is limited to the configured home server.');
      if (!await permitted(job.guildId, job.channelId)) throw new Error('Voice destination is unavailable.');
      return { schedule: await schedules.cancel(args.workerId, args.scheduleId) };
    }),
    tool('sharetv-create-link', 'Create a ShareTV share from programmeId, or channelId with startsAt/endsAt Unix seconds. Requires a ShareTV key with share creation permission.', {
      programmeId: text, channelId: text, startsAt: text, endsAt: text,
      title: { type: 'string', maxLength: 300 }
    }, [], async args => {
      if (!shareTvBase || !shareTvApiKey) throw new PartyError('ShareTV integration is not configured.');
      const base = new URL(shareTvBase);
      if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new PartyError('ShareTV link creation requires a clean HTTPS base URL.');
      const positiveInteger = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
      let selection;
      if (args.programmeId !== undefined) {
        if (!positiveInteger(args.programmeId) || ['channelId', 'startsAt', 'endsAt'].some(key => args[key] !== undefined)) throw new PartyError('Provide programmeId alone, or a channel and time range.');
        selection = { programIds: [Number(args.programmeId)], mode: 'programs' };
      } else {
        if (![args.channelId, args.startsAt, args.endsAt].every(positiveInteger) || Number(args.endsAt) <= Number(args.startsAt) || Number(args.endsAt) > 8640000000000) throw new PartyError('Provide channelId and increasing startsAt/endsAt Unix seconds.');
        selection = { channelId: Number(args.channelId), startsAt: Number(args.startsAt), endsAt: Number(args.endsAt), mode: 'range' };
      }
      const response = await fetchImpl(new URL('/api/integrations/discord/shares', base), {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': shareTvApiKey },
        body: JSON.stringify({ ...selection, ...(args.title ? { title: args.title } : {}) }),
        redirect: 'error', signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new PartyError(response.status === 401 || response.status === 403
        ? 'ShareTV rejected the key. Enable share creation permission on this integration key.'
        : 'ShareTV could not create the link. Check the selected programme or channel.');
      const chunks = []; let size = 0;
      if (!response.body) throw new PartyError('ShareTV returned an empty response.');
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 65536) throw new PartyError('ShareTV response exceeded its size limit.');
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const url = new URL(data.url, base);
      if (typeof data.slug !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(data.slug) ||
          url.origin !== base.origin || url.pathname !== '/s/' + data.slug || url.username || url.password || url.search || url.hash) throw new PartyError('ShareTV returned an invalid share URL.');
      return { slug: data.slug, source: url.href };
    }),
    tool('sharetv-schedule-hint', 'Get the scheduled start time for an existing ShareTV share URL.', { source: text }, ['source'],
      async args => getShareTvScheduleHint(args.source, { shareTvBase }), true),
    tool('sharetv-catalog', 'Search a configured ShareTV integration catalog for upcoming programmes and share URLs. Requires the catalog API adapter.', {
      query: { type: 'string', minLength: 2, maxLength: 200 }
    }, ['query'], async args => {
      if (typeof args.query !== 'string' || args.query.trim().length < 2 || args.query.length > 200) throw new Error('Use a search query between 2 and 200 characters.');
      if (!shareTvCatalogPath || !shareTvBase || !shareTvApiKey) throw new PartyError('ShareTV catalog search is not configured. You can schedule an existing ShareTV share link.');
      const base = new URL(shareTvBase);
      if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Catalog API keys require an HTTPS ShareTV base.');
      if (!shareTvCatalogPath.startsWith('/') || shareTvCatalogPath.startsWith('//') || shareTvCatalogPath.includes('?')) throw new Error('Invalid catalog path.');
      const url = new URL(shareTvCatalogPath, base);
      if (url.origin !== base.origin) throw new Error('Invalid catalog destination.');
      url.searchParams.set('q', args.query.trim());
      const response = await fetchImpl(url, { headers: { accept: 'application/json', 'X-API-Key': shareTvApiKey }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('ShareTV catalog unavailable.');
      if (!response.body) throw new Error('ShareTV catalog response is empty.');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 1024 * 1024) throw new Error('ShareTV catalog response too large.');
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(data.results)) throw new Error('Invalid ShareTV catalog response.');
      return { results: data.results.slice(0, 40).flatMap(item => {
        try {
          const positiveId = value => (typeof value === 'string' && /^[1-9]\d*$/.test(value) || Number.isSafeInteger(value) && value > 0) && Number.isSafeInteger(Number(value)) ? String(value) : null;
          const iso = value => {
            if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
            const [year, month, day] = value.slice(0, 10).split('-').map(Number);
            if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
            const ms = Date.parse(value);
            return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
          };
          const programmeId = positiveId(item.programmeId);
          const channelId = positiveId(item.channelId);
          const startAt = iso(item.startAt), endAt = iso(item.endAt);
          const validRange = startAt && endAt && Date.parse(endAt) > Date.parse(startAt);
          let source;
          if (typeof item.source === 'string' && item.source) {
            let url;
            try { url = new URL(item.source, base); } catch { /* Valid programme selections can still be used. */ }
            if (url && url.origin === base.origin && !url.username && !url.password && /^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) && !url.search && !url.hash) source = url.href;
          }
          if (!source && !programmeId && !(channelId && validRange)) return [];
          return [{ title: String(item.title || '').slice(0, 300),
            ...(source ? { source } : {}), ...(programmeId ? { programmeId } : {}),
            ...(channelId ? { channelId } : {}), startAt, endAt,
            ...(validRange ? { startsAt: String(Math.floor(Date.parse(startAt) / 1000)), endsAt: String(Math.floor(Date.parse(endAt) / 1000)) } : {}) }];
        } catch { return []; }
      }) };
    }, true)
  ];
}
module.exports = { createScheduleTools };
