'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createScheduleTools } = require('../src/botMcpSchedules');
const guildId = '123456789012345678';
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
