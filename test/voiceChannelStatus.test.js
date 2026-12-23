'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { VoiceChannelStatus, channelStatus } = require('../src/voiceChannelStatus');
const { applyVoiceChannelStatus, readStatus } = require('../src/streambot/voiceChannelStatus');

const guildId = '123456789012345678';
const channelId = '123456789012345679';
const worker = (id, title, extra = {}) => ({ id, deriveVoiceChannelStatus: true,
  capabilities: ['voice-channel-status'], status: { guildId, channelId, alive: true, inChannel: true,
    current: { title }, ...extra } });

function setup() {
  let value = 'Original status';
  const calls = [];
  const workers = new Map();
  const broker = { workers, getWorker: id => workers.get(id),
    async request(operation, payload, id) {
      calls.push({ operation, payload, id });
      if (workers.get(id).denied) return { ok: false };
      if (payload.expected !== undefined && value !== payload.expected) return { ok: false, changedExternally: true };
      const previous = value;
      value = payload.value;
      return { ok: true, previous };
    } };
  const coordinator = new VoiceChannelStatus(broker);
  const sync = async () => {
    coordinator.sync();
    let pending;
    while ((pending = [...coordinator.channels.values()].map(s => s.running).filter(Boolean)).length) await Promise.all(pending);
  };
  return { workers, coordinator, sync, calls, value: () => value, manual: text => { value = text; } };
}

test('status aggregates enabled workers and restores original on last departure', async () => {
  const s = setup();
  const a = worker('one', 'NBA Basketball');
  const b = worker('two', 'The Sopranos');
  const c = worker('three', 'Movie');
  s.workers.set(a.id, a);
  await s.sync();
  assert.equal(s.value(), '📺 NBA Basketball');
  await s.sync();
  assert.equal(s.calls.length, 1);
  s.workers.set(b.id, b);
  await s.sync();
  assert.equal(s.value(), '📺 NBA Basketball · The Sopranos');
  s.workers.set(c.id, c);
  await s.sync();
  assert.equal(s.value(), '🔴 3 streams live');
  await s.coordinator.release(c.id, c.status);
  assert.equal(s.value(), '📺 NBA Basketball · The Sopranos');
  assert.equal(c.status.alive, true);
  c.status = null;
  await s.coordinator.release(b.id, b.status);
  assert.equal(s.value(), '📺 NBA Basketball');
  await s.coordinator.release(a.id, a.status);
  assert.equal(s.value(), 'Original status');
  assert.equal(s.coordinator.channels.size, 0);
});

test('manual changes are respected and disabled/filler workers do not contribute', async () => {
  const s = setup();
  const a = worker('one', 'Movie');
  a.deriveVoiceChannelStatus = false;
  s.workers.set(a.id, a);
  await s.sync();
  assert.equal(s.calls.length, 0);
  a.deriveVoiceChannelStatus = true;
  await s.sync();
  s.manual('A human changed this');
  a.status.current.title = 'New title';
  await s.sync();
  a.status.current.isFiller = true;
  await s.sync();
  assert.equal(s.value(), 'A human changed this');
  assert.equal(s.coordinator.channels.size, 0);
});

test('permission failure tries another enabled worker once and music/EPG titles track content', async () => {
  const s = setup();
  const a = worker('one', 'Old', { musicMode: true });
  a.denied = true;
  const b = worker('two', 'Old');
  s.workers.set(a.id, a);
  s.workers.set(b.id, b);
  await s.sync();
  assert.deepEqual(s.calls.map(c => c.id), ['one', 'two']);
  await s.sync();
  assert.equal(s.calls.length, 2);
  assert.equal(channelStatus([a]), '🎵 Now playing: Old');
  b.status.current = { ...b.status.current, sourceKind: 'sharetv', presenceTitle: 'Old', contentTitle: 'New EPG title' };
  assert.equal(channelStatus([b]), '📺 New EPG title');
});

test('worker reads gateway status and writes only with permission and matching expected value', async () => {
  const client = new EventEmitter();
  client.ws = { broadcast(packet) {
    assert.deepEqual(packet, { op: 43, d: { guild_id: guildId, fields: ['status'] } });
    client.emit('raw', { t: 'CHANNEL_INFO', d: { guild_id: guildId, channels: [{ id: channelId, status: 'Old' }] } });
  } };
  const member = { voice: { channelId } };
  let allowed = true;
  client.channels = { cache: new Map([[channelId, { guildId, type: 'GUILD_VOICE', guild: { members: { me: member } }, permissionsFor: () => ({ has: name => allowed && name === 'SET_VOICE_CHANNEL_STATUS' }) }]]) };
  const writes = [];
  client.api = { channels: (id, route) => ({ put: async payload => writes.push({ id, route, payload }) }) };
  assert.equal(await readStatus(client, guildId, channelId), 'Old');
  assert.equal(client.listenerCount('raw'), 0);
  assert.deepEqual(await applyVoiceChannelStatus(client, { guildId, channelId, value: 'New', expected: 'Other' }), { ok: false, changedExternally: true });
  assert.equal(writes.length, 0);
  assert.deepEqual(await applyVoiceChannelStatus(client, { guildId, channelId, value: 'New', expected: 'Old' }), { ok: true, previous: 'Old' });
  assert.deepEqual(writes, [{ id: channelId, route: 'voice-status', payload: { data: { status: 'New' } } }]);
  allowed = false;
  assert.deepEqual(await applyVoiceChannelStatus(client, { guildId, channelId, value: 'New' }), { ok: false });
  member.voice.channelId = null;
  allowed = true;
  assert.deepEqual(await applyVoiceChannelStatus(client, { guildId, channelId, value: 'New' }), { ok: false });
  assert.equal(writes.length, 1);
});
