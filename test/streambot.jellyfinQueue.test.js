'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StreamControl } = require('../src/streambot/control');
const { StreamManager } = require('../src/streambot/streamManager');
const { jellyfinResolved } = require('../src/streambot/sources');
const { createJellyfinCatalog } = require('../src/jellyfinCatalog');
const itemId = 'a'.repeat(32);
const episode = (id, title) => ({ id, title, type: 'Episode', durationSec: 100 });
function setup(item = episode(itemId, 'Episode')) {
  const manager = new StreamManager({ channels: { cache: new Map([['c', {}]]) } }, null, { streamQueueLimit: 2 });
  const link = { guildId: 'g', channelId: 'c', streamer: { voiceConnection: {} }, pipeline: { enqueue: [], ready: Promise.resolve(true) } };
  manager.voiceLink = link;
  manager._video = async () => ({});
  manager.preparePlayback = async x => x;
  manager._ensureVoiceLink = async () => ({ ok: true, voiceLink: link, reused: true });
  manager._ensurePipeline = () => link.pipeline;
  manager._piece = (_, args) => ({ ...args, queueId: `q${Math.random()}` });
  manager._gapFillerEnabled = () => false;
  manager._refreshMusicQueue = async () => {};
  manager._pump = () => {};
  const catalog = { enabled: true, item: async () => item,
    episodes: async () => [episode('b'.repeat(32), 'First'), episode('c'.repeat(32), 'Second')],
    downloadUrl: id => `https://private/Items/${id}/Download?api_key=secret` };
  const control = new StreamControl({ streamManager: manager, jellyfinCatalog: catalog });
  const payload = { itemId, guildId: 'g', channelId: 'c', expectedVoice: { guildId: 'g', channelId: 'c' } };
  return { manager, control, catalog, payload };
}
test('season queues in catalog order atomically with deferred opaque episode references', async () => {
  const { manager, control, payload } = setup({ id: itemId, type: 'Season' });
  const result = await control.execute('queue-jellyfin', payload);
  assert.equal(result.ok, true);
  assert.equal(result.detail.count, 2);
  const queue = manager.voiceLink.pipeline.enqueue;
  assert.deepEqual(queue.map(x => x.title), ['First', 'Second']);
  assert.ok(queue.every(x => x.sourceKind === 'jellyfin' && /^jellyfin:[a-f0-9]{32}$/.test(x.sourceInput)));
  assert.equal(queue[1].streamUrl, null);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  const before = [...queue];
  assert.equal((await control.execute('queue-jellyfin', payload)).ok, false);
  assert.deepEqual(queue, before);
});
test('movie admission and voice/deadline guards fail without touching the queue', async () => {
  const { manager, control, payload } = setup({ id: itemId, title: 'Movie', type: 'Movie' });
  assert.equal((await control.execute('queue-jellyfin', { ...payload, expectedVoice: undefined })).ok, false);
  assert.equal((await control.execute('queue-jellyfin', { ...payload, deadline: Date.now() - 1 })).ok, false);
  assert.equal((await control.execute('queue-jellyfin', { ...payload, channelId: 'other' })).ok, false);
  assert.equal(manager.voiceLink.pipeline.enqueue.length, 0);
  assert.equal((await control.execute('queue-jellyfin', payload)).ok, true);
});
test('episode queues with an API key and no Jellyfin user ID', async () => {
  const { manager, payload } = setup();
  const jellyfinCatalog = createJellyfinCatalog({ baseUrl: 'https://jellyfin.example', apiKey: 'secret', userId: '',
    fetchImpl: async url => {
      const request = new URL(url);
      if (request.pathname !== '/Items' || request.searchParams.has('UserId')) return new Response(null, { status: 404 });
      assert.equal(request.searchParams.get('Ids'), itemId);
      return Response.json({ Items: [{ Id: itemId, Type: 'Episode', Name: 'Pilot', IndexNumber: 1 }],
        TotalRecordCount: 1 });
    } });
  const control = new StreamControl({ streamManager: manager, jellyfinCatalog });
  const result = await control.execute('queue-jellyfin', payload);
  assert.equal(result.ok, true);
  assert.equal(manager.voiceLink.pipeline.enqueue[0].title, 'Pilot');
  assert.equal(JSON.stringify(result).includes('secret'), false);
});
test('voice changed during catalog preparation cannot admit any items', async () => {
  const { manager, control, catalog, payload } = setup();
  catalog.item = async () => { manager.voiceLink.channelId = 'other'; return episode(itemId, 'Episode'); };
  assert.equal((await control.execute('queue-jellyfin', payload)).ok, false);
  assert.equal(manager.voiceLink.pipeline.enqueue.length, 0);
});
test('catalog exceptions and authenticated playback URLs never escape worker DTOs', async () => {
  const { manager, control, catalog, payload } = setup();
  const resolved = jellyfinResolved(episode(itemId, 'Episode'), catalog);
  manager.session = { ...resolved, sourceInput: `jellyfin:${itemId}`, queueId: 'current', thumbnail: 'https://private?api_key=secret', startedAt: Date.now() };
  const status = manager.status();
  assert.equal(status.streamUrl, null);
  assert.equal(status.current.thumbnail, null);
  assert.equal(JSON.stringify(status).includes('secret'), false);
  catalog.item = async () => { throw new Error('https://private?api_key=secret'); };
  assert.equal(JSON.stringify(await control.execute('queue-jellyfin', payload)).includes('secret'), false);
});
test('free-text source resolution cannot invoke the worker Jellyfin catalog', async () => {
  const { resolveSource } = require('../src/streambot/sources');
  const result = await resolveSource(`jellyfin:${itemId}`, {});
  assert.equal(result.available, false);
  assert.match(result.note, /catalog/);
});

test('play-batch routes mapped library items through scoped Jellyfin playback', async () => {
  const { manager, control, payload } = setup();
  const result = await control.execute('play-batch', { ...payload, sources: [{ itemId }], deadline: Date.now() + 10000 });
  assert.equal(result.ok, true);
  assert.equal(manager.voiceLink.pipeline.enqueue[0].sourceInput, 'jellyfin:' + itemId);
  assert.doesNotMatch(JSON.stringify(result.results), /secret|private/);
});

test('Jellyfin playlists enter the queue in saved order and audio requires music mode', async () => {
  const { catalog, manager, control, payload } = setup({ id: itemId, type: 'Playlist' });
  catalog.playlistItems = async () => [episode('b'.repeat(32), 'Second'), { ...episode('c'.repeat(32), 'First'), type: 'Audio' }];
  assert.equal((await control.execute('queue-jellyfin', payload)).ok, false);
  assert.equal(manager.voiceLink.pipeline.enqueue.length, 0);
  manager.musicMode = true;
  assert.equal((await control.execute('queue-jellyfin', payload)).ok, true);
  assert.deepEqual(manager.voiceLink.pipeline.enqueue.map(x => x.title), ['Second', 'First']);
});
