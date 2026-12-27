'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createScheduleTools } = require('../src/botMcpSchedules');
const guildId = '123456789012345678';
test('MCP queues a whole Jellyfin season by title and number on the selected worker', async () => {
  const channelId = '234567890123456789', seriesId = 'a'.repeat(32), seasonId = 'b'.repeat(32);
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: [guildId], schedules: {},
    jellyfin: { enabled: true,
      search: async title => [{ id: seriesId, title, type: 'Series' }],
      seasons: async id => { assert.equal(id, seriesId); return [{ id: seasonId, seasonNumber: 1 }]; },
      episodes: async id => [{ id, type: 'Episode' }]
    },
    broker: { getWorker: () => ({ capabilities: ['queue-jellyfin'],
      status: { guildId, channelId, inChannel: true, alive: true } }),
      request: async (...args) => { calls.push(args); return { ok: true, detail: { count: 13 } }; }
    }
  });
  const browse = tools.find(tool => tool.name === 'jellyfin-search').handler;
  assert.deepEqual((await browse({ seasonId })).items, [{ id: seasonId, type: 'Episode' }]);
  await assert.rejects(browse({ query: 'The Sopranos', seasonId }), /exactly one/);
  const queue = tools.find(tool => tool.name === 'queue-jellyfin').handler;
  assert.deepEqual(await queue({ workerId: 'one', title: 'The Sopranos', seasonNumber: '1' }), { ok: true, count: 13 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'queue-jellyfin');
  assert.equal(calls[0][1].itemId, seasonId);
  assert.deepEqual(calls[0][1].expectedVoice, { guildId, channelId });
  assert.equal(calls[0][2], 'one');
  await assert.rejects(queue({ workerId: 'one', title: 'The Sopranos', seasonNumber: '2' }), /matching season/);
  assert.equal(calls.length, 1);
});
test('MCP scheduling restricts destinations and filters schedule reads', async () => {
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: [guildId], shareTvBase: 'https://sharetv.example', broker: {
    listWorkers: () => [], getWorker: () => ({ capabilities: ['scheduled-play'], availableChannels: [{ guildId, id: '234567890123456789' }] })
  }, schedules: {
    list: () => [{ id: 'yes', guildId }, { id: 'no', guildId: '999999999999999999' }],
    add: async (...args) => { calls.push(args); return { id: 'saved' }; }
  } });
  const call = (name, args) => tools.find(tool => tool.name === name).handler(args);
  assert.deepEqual((await call('stream-schedules', { workerId: 'one' })).schedules.map(job => job.id), ['yes']);
  await assert.rejects(call('schedule-stream', { workerId: 'one', guildId: '999999999999999999' }), /outside/);
  await assert.rejects(call('schedule-stream', { workerId: 'one', guildId, channelId: 'no' }), /cannot access/);
  await assert.rejects(call('schedule-stream', { workerId: 'one', guildId, channelId: '234567890123456789', sources: ['http://localhost/s/game'] }), /configured ShareTV/);
  await call('schedule-stream', { workerId: 'one', guildId, channelId: '234567890123456789', sources: ['link'], startAt: 'future' });
  assert.equal(calls.length, 1);
});
test('catalog credentials go only to configured origin and results exclude foreign sources', async () => {
  let request;
  const tools = createScheduleTools({ allowedGuildIds: [guildId], broker: {}, schedules: {},
    shareTvBase: 'https://sharetv.example', shareTvApiKey: 'secret', shareTvCatalogPath: '/api/integrations/discord/catalog',
    fetchImpl: async (url, options) => {
      request = { url: url.href, options };
      return Response.json({ results: [
        { title: 'Game', source: '/s/game', startAt: 'future' },
        { title: 'Bad', source: 'https://attacker.example/s/game' }
      ] });
    }
  });
  const result = await tools.find(tool => tool.name === 'sharetv-catalog').handler({ query: 'MNF' });
  assert.equal(result.results.length, 1);
  assert.equal(request.url, 'https://sharetv.example/api/integrations/discord/catalog?q=MNF');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers['X-API-Key'], 'secret');
});

test('queue and music mode pin the active permitted worker destination and require new worker capability', async () => {
  const channelId = '234567890123456789';
  let current = { capabilities: ['scoped-playback'], status: { alive: true, inChannel: true, guildId, channelId } };
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: [guildId], broker: {
    getWorker: () => current, request: async (...args) => { calls.push(args); return { ok: true, musicMode: true }; }
  }, schedules: {} });
  const invoke = (name, args) => tools.find(tool => tool.name === name).handler(args);
  const args = { workerId: 'one', guildId, channelId };
  for (const source of ['https://youtube.com/watch?v=video&list=playlist', 'https://twitch.tv/primevideo', 'https://jellyfin.example/movie', 'share-slug']) {
    assert.equal((await invoke('queue', { ...args, source })).ok, true);
    assert.deepEqual(calls.at(-1), ['play', {
      guildId, channelId, source, expectedVoice: { guildId, channelId }, requestedBy: 'mcp'
    }, 'one']);
  }
  await invoke('set-music-mode', { ...args, enabled: false });
  assert.equal(calls.at(-1)[0], 'toggle-music-mode');
  assert.equal(calls.at(-1)[1].enabled, false);
  await assert.rejects(invoke('queue', { ...args, source: ' ' }), /Enter/);
  await assert.rejects(invoke('set-music-mode', { ...args, enabled: 'false' }), /boolean/);
  current = { ...current, status: { ...current.status, channelId: 'other' } };
  await assert.rejects(invoke('queue', { ...args, source: 'https://youtube.com/watch?v=x' }), /already be active/);
  current.capabilities = ['play'];
  await assert.rejects(invoke('queue', { ...args, source: 'x' }), /Rebuild/);
  assert.equal(calls.length, 5);
});

test('join allows idle destination only and playback controls are scoped and explicit', async () => {
  const channelId = '234567890123456789';
  let current = { capabilities: ['scoped-stream-control', 'scoped-playback'], status: null,
    availableChannels: [{ guildId, id: channelId }] };
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: [guildId], broker: {
    getWorker: () => current, request: async (...args) => { calls.push(args); return { ok: true, detail: { noOp: true } }; }
  }, schedules: {} });
  const call = (name, args) => tools.find(tool => tool.name === name).handler(args);
  const args = { workerId: 'one', guildId, channelId };
  await call('join', args);
  assert.deepEqual(calls[0][1].expectedVoice, { idle: true, guildId, channelId });
  await call('play', { ...args, source: 'https://youtube.com/watch?v=x' });
  assert.deepEqual(calls.at(-1)[1].expectedVoice, { idle: true, guildId, channelId });
  await assert.rejects(call('queue', { ...args, source: 'https://youtube.com/watch?v=x' }), /already be active/);
  current.capabilities = ['scoped-playback'];
  await assert.rejects(call('play', { ...args, source: 'https://youtube.com/watch?v=x' }), /Rebuild/);
  current.capabilities = ['scoped-stream-control', 'scoped-playback'];
  current.status = { alive: true, inChannel: true, guildId, channelId };
  for (const operation of ['pause', 'resume', 'skip', 'stop']) {
    assert.equal((await call(operation, args)).noOp, true);
    assert.deepEqual(calls.at(-1)[1].expectedVoice, { guildId, channelId });
  }
  current.status.channelId = 'other';
  await assert.rejects(call('join', args), /Rebuild/);
  assert.equal(calls.length, 6);
});

test('ShareTV create link validates selection and returned origin and sends scoped key', async () => {
  let request, denied = false, foreign = false;
  const tools = createScheduleTools({ broker: {}, schedules: {}, shareTvBase: 'https://sharetv.example', shareTvApiKey: 'key',
    fetchImpl: async (url, options) => {
      request = { url: url.href, options };
      return denied ? new Response('', { status: 401 }) : Response.json({ slug: 'game', url: foreign ? 'https://evil.example/s/game' : '/s/game' });
    } });
  const call = tools.find(tool => tool.name === 'sharetv-create-link').handler;
  await call({ programmeId: '42', title: 'Game' });
  assert.equal(request.url, 'https://sharetv.example/api/integrations/discord/shares');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers['X-API-Key'], 'key');
  assert.deepEqual(JSON.parse(request.options.body), { programIds: [42], mode: 'programs', title: 'Game' });
  await call({ channelId: '3', startsAt: '1800000000', endsAt: '1800003600' });
  await assert.rejects(call({ programmeId: '42', channelId: '3' }), /alone/);
  await assert.rejects(call({ channelId: '3', startsAt: '2', endsAt: '1' }), /increasing/);
  denied = true;
  await assert.rejects(call({ programmeId: '42' }), /creation permission/);
  denied = false; foreign = true;
  await assert.rejects(call({ programmeId: '42' }), /invalid share URL/);
});

test('catalogue programme selections flow into explicit link creation', async () => {
  const requests = [];
  const tools = createScheduleTools({ broker: {}, schedules: {}, shareTvBase: 'https://sharetv.example', shareTvApiKey: 'key',
    shareTvCatalogPath: '/api/integrations/discord/catalog', fetchImpl: async (url, options) => {
      requests.push({ url: url.href, options });
      return options.method === 'POST' ? Response.json({ slug: 'mnf', url: '/s/mnf' }) : Response.json({ results: [
        { title: 'MNF', programmeId: '42', channelId: 3, startAt: '2027-01-05T01:15:00Z', endAt: '2027-01-05T04:30:00Z' },
        { title: 'Range', source: 'http://[', channelId: '4', startAt: '2027-01-05T01:15:00Z', endAt: '2027-01-05T04:30:00Z' },
        { title: 'Bad', channelId: '4', startAt: '2027-02-30T01:15:00Z', endAt: '2027-03-05T04:30:00Z' },
        { title: 'Foreign', source: 'https://evil.example/s/no' },
        { title: 'Unsafe ID', programmeId: 9007199254740992 }
      ] });
    } });
  const row = (await tools.find(t => t.name === 'sharetv-catalog').handler({ query: 'MNF' })).results;
  assert.equal(row.length, 2);
  assert.equal(row[0].programmeId, '42');
  assert.equal(row[0].channelId, '3');
  assert.equal(row[0].startsAt, String(Date.parse(row[0].startAt) / 1000));
  assert.equal('source' in row[0], false);
  const result = await tools.find(t => t.name === 'sharetv-create-link').handler({ programmeId: row[0].programmeId });
  assert.equal(result.source, 'https://sharetv.example/s/mnf');
  assert.deepEqual(JSON.parse(requests[1].options.body), { programIds: [42], mode: 'programs' });
});

test('batch queue and queue management remain scoped, compact and paginated', async () => {
  const channelId = '234567890123456789';
  const status = { alive: true, inChannel: true, guildId, channelId, queue: [
    { id: 'filler', isFiller: true }, { id: 'a', title: 'https://private.example/token' }, { id: 'b', title: 'Movie', durationSec: 12 }
  ] };
  const current = { capabilities: ['scoped-queue-management'], status };
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: [guildId], broker: {
    requestTimeoutMs: 60000, getWorker: () => current, request: async (...args) => {
      calls.push(args);
      if (args[0] === 'queue-list') return { ok: true, status };
      return { ok: true, results: [{ index: 0, ok: true }, { index: 1, ok: false, processed: false }] };
    }
  }, schedules: {} });
  const call = (name, more = {}) => tools.find(tool => tool.name === name).handler({ workerId: 'one', guildId, channelId, ...more });
  const batch = await call('queue', { sources: ['one', 'two'] });
  assert.deepEqual(batch.results, [{ index: 0, ok: true }, { index: 1, ok: false, processed: false }]);
  assert.equal(calls[0][0], 'play-batch');
  assert.ok(calls[0][1].deadline > Date.now());
  assert.deepEqual(calls[0][1].expectedVoice, { guildId, channelId });
  const listing = await call('queue-list', { offset: '0', limit: '1' });
  assert.deepEqual(listing, { total: 2, offset: 0, items: [{ id: 'a', title: 'Media item', durationSec: null }] });
  await call('queue-reorder', { ids: ['b', 'a'] });
  assert.equal(calls.at(-1)[0], 'reorder');
  await call('queue-remove', { ids: ['a'] });
  assert.equal(calls.at(-1)[0], 'remove-queued-batch');
  await assert.rejects(call('queue', { source: 'one', sources: ['two'] }), /exclusively/);
  await assert.rejects(call('queue', { sources: Array(11).fill('one') }), /1–10/);
  current.status = { ...status, channelId: '999999999999999999' };
  await assert.rejects(call('queue-list'), /already be active/);
});

test('join-me moves an active worker to the operator’s channel in another server', async () => {
  const channelId = '234567890123456789', oldChannel = '345678901234567890';
  const externalGuild = '456789012345678901';
  const calls = [];
  const current = { capabilities: ['scoped-stream-control', 'scoped-move'],
    status: { alive: true, inChannel: true, guildId, channelId: oldChannel },
    availableChannels: [{ guildId: externalGuild, id: channelId }] };
  const tools = createScheduleTools({
    allowedGuildIds: [guildId, externalGuild], schedules: {},
    currentVoice: async id => { assert.equal(id, 'one'); return { guildId: externalGuild, channelId }; },
    broker: { getWorker: () => current, request: async (...args) => { calls.push(args); return { ok: true }; } }
  });
  const join = tools.find(tool => tool.name === 'join').handler;
  assert.deepEqual(await join({ workerId: 'one' }), { ok: true, guildId: externalGuild, channelId });
  assert.equal(calls[0][0], 'move');
  assert.deepEqual(calls[0][1].expectedVoice, { guildId, channelId: oldChannel });
  assert.equal(calls[0][1].guildId, externalGuild);
  assert.equal(calls[0][1].channelId, channelId);
  current.availableChannels = [];
  await assert.rejects(join({ workerId: 'one' }), /cannot access/);
  assert.equal(calls.length, 1);
});

test('discovered streaming scope keeps schedules home-only and checks both move destinations', async () => {
  const external = '345678901234567890', channelId = '234567890123456789', sourceChannel = '456789012345678901';
  let sourceAllowed = false;
  const calls = [];
  const tools = createScheduleTools({ allowedGuildIds: null, scheduleGuildId: guildId,
    canUseChannel: async (id, server) => server === external && (id === channelId || sourceAllowed && id === sourceChannel),
    currentVoice: async () => ({ guildId: external, channelId }),
    broker: { getWorker: () => ({ capabilities: ['operator-channels', 'scoped-stream-control', 'scoped-move'],
      status: { alive: true, inChannel: true, guildId: external, channelId: sourceChannel },
      availableChannels: [{ id: channelId, guildId: external }] }),
      request: async (...args) => { calls.push(args); return { ok: true }; } },
    schedules: { list: () => [{ id: 'external', guildId: external, channelId }] }
  });
  const invoke = (name, args) => tools.find(tool => tool.name === name).handler(args);
  await assert.rejects(invoke('join', { workerId: 'one' }), /Current voice destination/);
  assert.equal(calls.length, 0);
  sourceAllowed = true;
  assert.equal((await invoke('join', { workerId: 'one' })).ok, true);
  assert.equal(calls[0][0], 'move');
  assert.deepEqual(calls[0][1].expectedVoice, { guildId: external, channelId: sourceChannel });
  assert.deepEqual(await invoke('stream-schedules', { workerId: 'one' }), { schedules: [] });
  await assert.rejects(invoke('schedule-stream', { workerId: 'one', guildId: external, channelId }), /home server/);
});

test('combined content search keeps private metadata out of results and resolves scoped links for playback', async () => {
  const { createControlTool } = require('../src/botMcpControl');
  const channelId = '234567890123456789', itemId = 'f'.repeat(32);
  const target = { guildId, channelId, workerId: 'one' };
  const calls = [];
  let time = 0;
  const options = {
    allowedGuildIds: [guildId], origin: 'https://discord.example', now: () => time,
    youtube: async () => [{ id: 'abcdefghijk', title: 'Clip', durationSec: 90,
      description: 'Details https://youtu.be/abcdefghijk', thumbnail: 'private' }],
    jellyfin: { enabled: true, search: async () => [
      { type: 'Series', id: 'a'.repeat(32), title: 'Show' },
      { type: 'Episode', id: itemId, title: 'Pilot', seriesTitle: 'Show', year: 2020,
        seasonNumber: 1, episodeNumber: 1, durationSec: 600, overview: 'Story https://private/api?ApiKey=secret' }
    ] },
    broker: { getWorker: () => ({ capabilities: ['queue-jellyfin', 'scoped-playback', 'scoped-queue-management'],
      status: { guildId, channelId, inChannel: true, alive: true } }),
      request: async (op, data) => { calls.push([op, data]); return { ok: true, detail: { queued: true } }; } }
  };
  const { createContentSearch } = require('../src/botMcpContent');
  const content = createContentSearch(options);
  const tool = createControlTool(createScheduleTools({ ...options, content }));
  const run = (command, args, subject = 'owner') => tool.handler({ command, arguments: args }, { subject });
  const result = await content.tool.handler({ query: 'show' }, { subject: 'owner' });
  assert.doesNotMatch(JSON.stringify(result), /youtube|jellyfin|private|secret|abcdefghijk|ffffffff/i);
  const [clip, pilot] = result.query_results;
  for (const { url } of result.query_results) assert.match(url, /^https:\/\/discord\.example\/content\/[a-f0-9-]{36}$/);
  assert.deepEqual(clip, { type: 'static-content', title: 'Clip', description: 'Details', durationSec: 90, url: clip.url });
  assert.deepEqual(pilot, { type: 'static-content', title: 'Pilot', description: 'Story', durationSec: 600, url: pilot.url,
    year: 2020, seriesTitle: 'Show', seasonNumber: 1, episodeNumber: 1 });
  await run('queue', { ...target, source: pilot.url });
  assert.equal(calls[0][0], 'queue-jellyfin');
  assert.equal(calls[0][1].itemId, itemId);
  const direct = 'https://www.youtube.com/watch?v=abcdefghijk';
  await run('play', { ...target, sources: [pilot.url, clip.url, 'slug'] });
  assert.deepEqual(calls[1][1].sources, [{ itemId }, direct, 'slug']);
  await assert.rejects(run('queue', { ...target, source: pilot.url }, 'other'), /expired/);
  await assert.rejects(run('play', { ...target, source: clip.url + '?bad' }), /expired/);
  time = 1800000 - 1;
  await run('play', { ...target, source: clip.url });
  assert.equal(calls[2][1].source, direct);
  time++;
  await assert.rejects(run('queue', { ...target, sources: ['slug', clip.url] }), /expired/);
  assert.equal(calls.length, 3);
  options.youtube = async () => { throw Error('secret'); };
  const search = createContentSearch(options).tool.handler;
  assert.equal((await search({ query: 'show' })).query_results.length, 1);
  options.jellyfin.search = options.youtube;
  await assert.rejects(search({ query: 'show' }), /Content search is unavailable/);
});

test('playlist search maps both catalogs without leaking direct links or IDs', async () => {
  const { createContentSearch } = require('../src/botMcpContent');
  const id = 'PL123456789abcdef', libraryId = 'e'.repeat(32);
  const { tool, resolve } = createContentSearch({ origin: 'https://example.org',
    youtube: async (_, { type }) => {
      assert.equal(type, 'playlist');
      return [{ type, id, title: 'Course', description: 'Part one YouTube https://youtu.be/abc' },
        { id: 'abcdefghijk', title: 'Single' }];
    },
    jellyfin: { enabled: true, search: async () => [
      { type: 'Playlist', id: libraryId, title: 'Tutorials', overview: 'yOuTube example.org/demo Episodes' }
    ] }
  });
  const principal = { subject: 'owner' };
  const { query_results: rows } = await tool.handler({ query: 'course', type: 'playlist' }, principal);
  assert.deepEqual(rows.map(row => row.type), ['playlist', 'playlist']);
  assert.deepEqual(rows.map(row => row.description), ['Part one', 'Episodes']);
  assert.doesNotMatch(JSON.stringify(rows), /youtube|jellyfin|PL123456|eeeeeeeeeeeeeeee|\/demo/i);
  assert.equal(resolve(rows[0].url, principal), 'https://www.youtube.com/playlist?list=' + id);
  assert.deepEqual(resolve(rows[1].url, principal), { itemId: libraryId });
});
