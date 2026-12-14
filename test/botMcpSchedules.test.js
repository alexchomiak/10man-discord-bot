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
