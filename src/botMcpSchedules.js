'use strict';
const { getShareTvScheduleHint } = require('./streambot/sources');
const { PartyError } = require('./partyManager');
const ID = /^\d{17,20}$/;
function createScheduleTools({ broker, schedules, allowedGuildIds = [], canUseChannel, lobbyId, shareTvBase, shareTvApiKey, shareTvCatalogPath, fetchImpl = fetch }) {
  const allowed = new Set(allowedGuildIds);
  const guild = id => { if (!ID.test(id || '') || !allowed.has(id)) throw new Error('Server is outside MCP access.'); };
  const tool = (name, description, properties, required, handler, readOnly = false) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: true }, handler
  });
  const text = { type: 'string', minLength: 1, maxLength: 2048 };
  const permitted = async (guildId, channelId) => allowed.has(guildId) && (!lobbyId || channelId !== lobbyId) &&
    (!canUseChannel || await canUseChannel(channelId));
  async function filterDestinations(values, channelId) {
    const result = [];
    for (const value of values) {
      if (await permitted(value.guildId, channelId(value))) result.push(value);
    }
    return result;
  }
  const worker = id => {
    const value = broker.getWorker(id);
    if (!value) throw new Error('Worker is offline.');
    return value;
  };
  async function activePlayback(args, operation, extra = {}, allowIdle = false) {
    guild(args.guildId);
    if (!ID.test(args.channelId || '')) throw new PartyError('Provide a valid voice channel ID.');
    if (!await permitted(args.guildId, args.channelId)) throw new PartyError('Voice destination is unavailable.');
    const current = worker(args.workerId);
    if (!current.capabilities?.includes(['play', 'toggle-music-mode'].includes(operation) ? 'scoped-playback' : 'scoped-stream-control')) throw new PartyError('Rebuild this worker before using MCP playback controls.');
    const joiningIdle = (operation === 'join' || allowIdle) && !current.status?.inChannel && current.status?.alive !== true;
    if (joiningIdle && !current.capabilities?.includes('scoped-stream-control')) throw new PartyError('Rebuild this worker before using MCP playback controls.');
    if (!joiningIdle && (!current.status?.alive || !current.status.inChannel ||
        current.status.guildId !== args.guildId || current.status.channelId !== args.channelId)) {
      throw new PartyError('The worker must already be active in the selected voice channel.');
    }
    if ((operation === 'join' || joiningIdle) && !current.availableChannels?.some(channel => channel.guildId === args.guildId && channel.id === args.channelId)) throw new PartyError('Worker cannot access that voice destination.');
    const result = await broker.request(operation, {
      ...extra, guildId: args.guildId, channelId: args.channelId,
      expectedVoice: joiningIdle ? { idle: true, guildId: args.guildId, channelId: args.channelId } : { guildId: args.guildId, channelId: args.channelId }, requestedBy: 'mcp'
    }, args.workerId);
    return { ok: result?.ok === true, ...(result?.detail?.noOp === true ? { noOp: true } : {}),
      ...(operation === 'play' ? { accepted: result?.ok === true, queued: result?.detail?.queued === true } : operation === 'toggle-music-mode' ? { enabled: result?.musicMode === true } : {}),
      ...(!result?.ok ? { error: 'Worker rejected the operation. Check its active voice destination and configuration.' } : {}) };
  }
  return [
    ...['join', 'pause', 'resume', 'skip', 'stop'].map(operation => tool(operation,
      operation === 'join' ? 'Join an eligible voice destination only when idle or already there.' :
        operation === 'stop' ? 'Stop playback and leave the selected active voice channel.' :
          operation + ' playback on the selected active worker.',
      { workerId: text, guildId: text, channelId: text }, ['workerId', 'guildId', 'channelId'],
      args => activePlayback(args, operation))),
    tool('play', 'Join an idle worker and start a source, or add to its FIFO when already playing in the selected channel.',
      { workerId: text, guildId: text, channelId: text, source: text }, ['workerId', 'guildId', 'channelId', 'source'],
      args => {
        if (typeof args.source !== 'string' || !args.source.trim() || args.source.length > 2048) throw new PartyError('Enter a media URL or ShareTV slug.');
        return activePlayback(args, 'play', { source: args.source.trim() }, true);
      }),
    tool('queue', 'Add one source or playlist to an already joined worker using the same resolver and FIFO behavior as the web app.', {
      workerId: text, guildId: text, channelId: text, source: text
    }, ['workerId', 'guildId', 'channelId', 'source'], async args => {
      if (typeof args.source !== 'string' || !args.source.trim() || args.source.length > 2048) throw new PartyError('Enter a media URL or ShareTV slug.');
      return activePlayback(args, 'play', { source: args.source.trim() });
    }),
    tool('set-music-mode', 'Set music mode explicitly on an already joined worker. Switching modes can briefly buffer current playback.', {
      workerId: text, guildId: text, channelId: text, enabled: { type: 'boolean' }
    }, ['workerId', 'guildId', 'channelId', 'enabled'], async args => {
      if (typeof args.enabled !== 'boolean') throw new PartyError('Enabled must be a boolean.');
      return activePlayback(args, 'toggle-music-mode', { enabled: args.enabled });
    }),
    tool('stream-workers', 'List streaming workers and permitted voice destinations.', {}, [], async () => ({
      workers: await Promise.all(broker.listWorkers().map(async value => ({ id: value.id,
        supportsScheduling: value.capabilities?.includes('scheduled-play') === true,
        inVoice: value.status?.inChannel === true,
        musicMode: value.musicMode === true,
        supportsPlaybackControl: value.capabilities?.includes('scoped-playback') === true,
        supportsStreamControl: value.capabilities?.includes('scoped-stream-control') === true,
        currentChannel: value.status?.inChannel && await permitted(value.status.guildId, value.status.channelId)
          ? { guildId: value.status.guildId, channelId: value.status.channelId } : null,
        channels: (await filterDestinations(value.availableChannels || [], channel => channel.id))
          .map(({ id, name, guildId, guildName }) => ({ id, name, guildId, guildName })) })))
    }), true),
    tool('stream-schedules', 'List scheduled streams for a worker in permitted servers.', { workerId: text }, ['workerId'],
      async args => ({ schedules: (await filterDestinations(schedules.list(args.workerId), job => job.channelId))
        .map(({ id, workerId, guildId, channelId, channelName, startAt, status }) =>
          ({ id, workerId, guildId, channelId, channelName, startAt, status })) }), true),
    tool('schedule-stream', 'Schedule ShareTV shares to interrupt playback at a future ISO timestamp with timezone. Choose an explicit worker and accessible voice destination.', {
      workerId: text, guildId: text, channelId: text, startAt: text, nickname: text,
      sources: { type: 'array', items: text, minItems: 1, maxItems: 100 }
    }, ['workerId', 'guildId', 'channelId', 'startAt', 'sources'], async args => {
      guild(args.guildId);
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
      if (!await permitted(job.guildId, job.channelId)) throw new Error('Voice destination is unavailable.');
      return { schedule: await schedules.cancel(args.workerId, args.scheduleId) };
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
          const source = new URL(item.source, base);
          if (source.origin !== base.origin || source.username || source.password || !/^\/s\/[A-Za-z0-9_-]+\/?$/.test(source.pathname) || source.search || source.hash) return [];
          return [{ title: String(item.title || '').slice(0, 300), source: source.href,
            startAt: typeof item.startAt === 'string' ? item.startAt : null,
            endAt: typeof item.endAt === 'string' ? item.endAt : null }];
        } catch { return []; }
      }) };
    }, true)
  ];
}
module.exports = { createScheduleTools };
