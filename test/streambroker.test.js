'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { StreamBroker } = require('../src/streamBroker');
const { StreamBrokerClient } = require('../src/streambot/brokerClient');
const { StreamControl } = require('../src/streambot/control');
const { streamCommand, playerCommand, setStreamNameCommand, playerComponents, setStreambotNickname } = require('../src/streamInteractions');

async function until(check) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('condition did not settle');
}

test('broker: default and explicit worker routing, command correlation and status updates', async t => {
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', defaultWorkerId: 'primary', log: () => {} });
  const server = broker.start();
  await once(server, 'listening');
  const calls = [];
  const manager = { videoQuality: () => ({ width: 1920, height: 1080, bitrateKbps: 4000 }), queueLimit: 250, client: { user: { id: '111111111111111111', globalName: 'Music Bot', username: 'musicbot',
    displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/111111111111111111/avatar.png' } }, config: { dashboardAccessCode: 'abcdef' },
    status: () => ({ title: 'Video', paused: false, queued: 1 }) };
  const control = { execute: async (operation, payload) => {
    if (operation === 'list-channels') return { ok: true, availableChannels: [] };
    calls.push({ operation, payload });
    return { ok: true, message: `${operation} ok`, status: manager.status() };
  } };
  const worker = new StreamBrokerClient({
    url: `ws://127.0.0.1:${broker.port}`,
    secret: 'test-secret', workerId: 'primary', control, streamManager: manager, log: () => {}
  });
  const secondaryCalls = [];
  const secondary = new StreamBrokerClient({
    url: `ws://127.0.0.1:${broker.port}`,
    secret: 'test-secret', workerId: 'youtube',
    control: { execute: async (operation, payload) => {
      if (operation === 'list-channels') return { ok: true, availableChannels: [] };
      secondaryCalls.push({ operation, payload });
      return { ok: true, message: `youtube ${operation} ok`, status: manager.status() };
    } },
    streamManager: { ...manager, queueLimit: 75, config: { dashboardAccessCode: 'ghijkl' } }, log: () => {}
  });
  t.after(async () => { worker.close(); secondary.close(); await broker.close(); });
  worker.start();
  secondary.start();
  await until(() => broker.listWorkers().length === 2);

  const result = await broker.request('scrub', { deltaSec: 30 });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.message, 'scrub ok');
  assert.deepStrictEqual(calls, [{ operation: 'scrub', payload: { deltaSec: 30 } }]);
  const secondaryResult = await broker.request('pause', {}, 'youtube');
  assert.strictEqual(secondaryResult.message, 'youtube pause ok');
  assert.deepStrictEqual(secondaryCalls, [{ operation: 'pause', payload: {} }]);
  assert.strictEqual(broker.resolveWorkerId(null), 'primary');
  assert.deepStrictEqual(broker.listWorkers().map(item => item.id).sort(), ['primary', 'youtube']);
  assert.deepStrictEqual(broker.getWorker('primary').videoQuality, { width: 1920, height: 1080, bitrateKbps: 4000 });
  assert.strictEqual(broker.getWorkerByAccessCode('abcdef').videoQuality, undefined);
  manager.videoQuality = () => ({ width: 1280, height: 720, bitrateKbps: 2000 });
  worker._publishStatus();
  await until(() => broker.getWorker('primary').videoQuality.height === 720);
  assert.strictEqual(broker.getWorker('primary').queueLimit, 250);
  assert.strictEqual(broker.getWorker('youtube').queueLimit, 75);
  assert.strictEqual(broker.getWorkerByAccessCode('abcdef').queueLimit, undefined);
  assert.strictEqual(broker.getWorker('primary').userId, '111111111111111111');
  assert.deepStrictEqual(broker.getWorker('primary').profile, { displayName: 'Music Bot', globalName: 'Music Bot',
    nickname: null, guildId: null, username: 'musicbot', avatarUrl: 'https://cdn.discordapp.com/avatars/111111111111111111/avatar.png' });
  assert.strictEqual(broker.getWorkerByAccessCode('abcdef').id, 'primary');
  assert.strictEqual(broker.getWorkerByAccessCode('ghijkl').id, 'youtube');
  assert.strictEqual(broker.getWorkerByAccessCode('wrong'), null);
  assert(!JSON.stringify(broker.listWorkers()).includes('abcdef'));
  assert(!broker.getWorker('primary').capabilities.includes('setDisplayName'));
  worker.close();
  await until(() => broker.getWorkerByAccessCode('abcdef') === null);
  assert.strictEqual(broker.getWorkerByAccessCode('ghijkl').id, 'youtube');
});

test('Discord stream commands expose every operation and player scrub buttons', () => {
  const stream = streamCommand.toJSON();
  assert.deepStrictEqual(stream.options.map(option => option.name), [
    'ping', 'play', 'join', 'stop', 'status', 'skip', 'scrub', 'pause', 'resume', 'catchup'
  ]);
  assert.strictEqual(playerCommand.toJSON().name, 'player');
  const setName = setStreamNameCommand.toJSON();
  assert.strictEqual(setName.name, 'set-stream-name');
  assert.deepStrictEqual(setName.options.map(option => option.name), ['name', 'bot']);
  const rows = playerComponents('primary').map(row => row.toJSON());
  const labels = rows.flatMap(row => row.components.map(component => component.label));
  assert.deepStrictEqual(labels, ['Pause', 'Resume', '−1m', '−30s', '−5s', '+5s', '+30s', '+1m', 'Progress: Off']);
  assert.equal(playerComponents('primary', { progressOverlay: true })[3].toJSON().components[0].label, 'Progress: On');
  assert(rows.flatMap(row => row.components).every(component => component.custom_id.includes('primary')));
});

test('progress toggle is routed to one worker and returns its new state', async () => {
  const calls = [];
  const manager = {
    progressOverlay: false,
    status: () => null,
    toggleProgressOverlay: async () => {
      manager.progressOverlay = !manager.progressOverlay;
      calls.push(manager.progressOverlay);
      return { ok: true, enabled: manager.progressOverlay, available: false, restarted: false };
    }
  };
  const control = new StreamControl({ streamManager: manager });
  const result = await control.execute('toggle-overlay');
  assert.deepStrictEqual(calls, [true]);
  assert.equal(result.progressOverlay, true);
  assert.match(result.message, /VOD with a known duration/);
});

test('each worker reports its own discovered accessible channels at startup', async t => {
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', defaultWorkerId: 'one', log: () => {} });
  await once(broker.start(), 'listening');
  const guildId = '555555555555555555';
  const firstId = '666666666666666666';
  const secondId = '777777777777777777';
  const makeWorker = (id, accessible) => new StreamBrokerClient({
    url: `ws://127.0.0.1:${broker.port}`, secret: 'test-secret', workerId: id,
    streamManager: { client: { user: { id: id === 'one' ? '111111111111111111' : '222222222222222222' } },
      config: { dashboardAccessCode: id === 'one' ? 'abcdef' : 'ghijkl',
        externalChannels: [{ guildId, id: firstId }, { guildId, id: secondId }] }, status: () => null },
    control: { execute: async operation => operation === 'list-channels'
      ? { ok: true, availableChannels: accessible.map(channelId => ({ guildId, guildName: 'Friends',
        id: channelId, name: channelId === firstId ? 'Movies' : 'Music', type: 'GUILD_VOICE' })) }
      : { ok: false } }, log: () => {}
  });
  const one = makeWorker('one', [firstId]);
  const two = makeWorker('two', [secondId]);
  t.after(async () => { one.close(); two.close(); await broker.close(); });
  one.start(); two.start();
  await until(() => broker.getWorker('one')?.availableChannels.length === 1 &&
    broker.getWorker('two')?.availableChannels.length === 1);
  assert.deepStrictEqual(broker.getWorker('one').availableChannels.map(channel => channel.id), [firstId]);
  assert.deepStrictEqual(broker.getWorker('two').availableChannels.map(channel => channel.id), [secondId]);
});

test('primary worker resolves external voice channel names without serializing Discord objects', async () => {
  const guildId = '555555555555555555';
  const channelId = '666666666666666666';
  const channel = { id: channelId, guildId, name: 'Watch party', type: 'GUILD_VOICE', permissionsFor: () => ({ has: () => true }) };
  const guild = { id: guildId, name: 'Friends server', members: { me: {} }, channels: {
    cache: new Map(), fetch: async id => id === channelId ? channel : null
  } };
  const control = new StreamControl({ streamManager: { status: () => null }, client: {
    guilds: { cache: new Map(), fetch: async id => id === guildId ? guild : null }
  } });
  const result = await control.execute('resolve-channel', { guildId, channelId });
  assert.deepEqual(result, { ok: true, guildId, guildName: 'Friends server',
    channelId, channelName: 'Watch party', channelType: 'GUILD_VOICE' });
  assert.equal((await control.execute('resolve-channel', { guildId, channelId: 'bad' })).ok, false);
});

test('control reports a failed Stop when Discord voice leave is unconfirmed', async () => {
  const control = new StreamControl({ streamManager: {
    stop: async () => false,
    status: () => ({ inChannel: true, alive: false })
  } });
  const result = await control.execute('stop');
  assert.equal(result.ok, false);
  assert.match(result.message, /still shows this account in voice/);
  assert.equal(result.status.inChannel, true);
});

test('broker offline errors identify connected worker IDs', async t => {
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', defaultWorkerId: 'one', log: () => {} });
  const server = broker.start();
  await once(server, 'listening');
  const manager = { client: { user: { id: '222222222222222222' } },
    config: { dashboardAccessCode: 'mnopqr' }, status: () => null };
  const primary = new StreamBrokerClient({
    url: `ws://127.0.0.1:${broker.port}`,
    secret: 'test-secret', workerId: 'primary',
    control: { execute: async () => ({ ok: true }) }, streamManager: manager, log: () => {}
  });
  t.after(async () => { primary.close(); await broker.close(); });
  primary.start();
  await until(() => broker.listWorkers().length === 1);
  await assert.rejects(() => broker.request('status'), /Streambot 'one' is offline\. Connected workers: primary\./);
});

test('control: join results are JSON-safe when manager returns live timer objects', async () => {
  const circular = {};
  circular.timer = circular;
  const manager = {
    status: () => ({ alive: true }),
    ensureChannel: async () => ({ ok: true, reused: true, fillerStarted: false, voiceLink: circular }),
    start: async () => ({ ok: true, queued: false, chained: true, bufferInserted: false, session: circular, pipeline: circular })
  };
  const control = new StreamControl({ streamManager: manager, config: { guildId: 'g', streamChannelId: 'c' } });
  const joined = await control.execute('join');
  assert.doesNotThrow(() => JSON.stringify(joined));
  assert.deepStrictEqual(joined.detail, { reused: true, fillerStarted: false });
});

test('broker client: a circular command result gets a serializable failure response', async () => {
  const sent = [];
  const logs = [];
  const circular = {};
  circular.self = circular;
  const manager = { status: () => null };
  const client = new StreamBrokerClient({
    workerId: 'one', streamManager: manager,
    control: { execute: async () => ({ ok: true, detail: circular }) },
    log: line => logs.push(line)
  });
  client.socket = { readyState: WebSocket.OPEN, send: payload => sent.push(JSON.parse(payload)) };
  await client._message(Buffer.from(JSON.stringify({ type: 'command', requestId: 'r1', operation: 'join', payload: {} })));
  assert.strictEqual(sent[0].type, 'result');
  assert.strictEqual(sent[0].requestId, 'r1');
  assert.strictEqual(sent[0].result.ok, false);
  assert.match(logs[0], /serialization failed/);
  assert.strictEqual(client.results.has('r1'), false);
});

test('/set-stream-name changes the connected worker nickname through the CS app bot', async () => {
  const changes = [];
  const interaction = {
    user: { id: '333333333333333333' },
    guild: {
      name: 'Movie Club',
      members: {
        fetch: async id => ({
          manageable: true,
          setNickname: async (name, reason) => changes.push({ id, name, reason })
        })
      }
    }
  };
  const broker = { getWorker: id => id === 'one' ? { id, userId: '444444444444444444' } : null };
  const message = await setStreambotNickname(interaction, broker, 'one', 'Movie Night');
  assert.match(message, /Movie Night.*Movie Club/);
  assert.deepStrictEqual(changes, [{
    id: '444444444444444444',
    name: 'Movie Night',
    reason: 'Stream name set by 333333333333333333'
  }]);
  await assert.rejects(
    () => setStreambotNickname(interaction, broker, 'offline', 'Movie Night'),
    /offline or has not registered/
  );
});

test('broker accepts more than 100 worker channels, sanitizes them and omits public discovery', async t => {
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', log: () => {} });
  await once(broker.start(), 'listening');
  const worker = new StreamBrokerClient({ url: `ws://127.0.0.1:${broker.port}`, secret: 'test-secret', workerId: 'primary',
    streamManager: { config: { dashboardAccessCode: 'abcdef' }, client: { user: { id: '111111111111111111' } }, status: () => null },
    control: { execute: async () => ({ ok: true, availableChannels: [] }) }, log: () => {} });
  t.after(async () => { worker.close(); await broker.close(); });
  worker.start();
  await until(() => broker.getWorker('primary'));
  const channels = Array.from({ length: 250 }, (_, i) => ({ guildId: '555555555555555555', guildName: 'Friends',
    id: String(100000000000000000n + BigInt(i)), name: 'Voice', type: 2, privateMetadata: 'omit' }));
  worker._send({ type: 'available-channels', channels: [...channels, { guildId: 'bad', id: 'bad', name: 'Bad' }] });
  await until(() => broker.getWorker('primary').availableChannels.length === 250);
  assert.equal(broker.getWorker('primary').availableChannels[0].privateMetadata, undefined);
  assert.equal(broker.getWorkerByAccessCode('abcdef').availableChannels, undefined);
  assert.equal(broker.getWorkerByAccessCode('abcdef').externalChannels, undefined);
});

test('preview controls accept atomic snapshot mode and reject conflicting or malformed modes', async () => {
  const { StreamManager } = require('../src/streambot/streamManager');
  const manager = new StreamManager({}, null, {});
  const control = new StreamControl({ streamManager: manager });
  const snapshots = await control.execute('set-content-preview', { enabled: false, snapshotEnabled: true });
  assert.equal(snapshots.contentSnapshotPreview, true); assert.equal(snapshots.contentAwareImagePreview, false);
  assert.equal((await control.execute('set-content-preview', { enabled: true, snapshotEnabled: true })).ok, false);
  assert.equal((await control.execute('set-content-preview', { enabled: false, snapshotEnabled: 'bad' })).ok, false);
  const aware = await control.execute('set-content-preview', { enabled: true });
  assert.equal(aware.contentSnapshotPreview, false); assert.equal(aware.contentAwareImagePreview, true);
});

test('broker socket errors and malformed JSON values cannot escape into the website process', () => {
  const { EventEmitter } = require('node:events');
  const broker = new StreamBroker({ secret: 'test-secret', log: () => {} });
  const socket = new EventEmitter();
  const closes = [];
  socket.close = (code, reason) => { closes.push([code, reason]); socket.emit('close'); };
  socket.terminate = () => socket.emit('close');
  broker._connection(socket, { headers: { authorization: 'Bearer test-secret' } });
  assert.doesNotThrow(() => socket.emit('message', Buffer.from('null')));
  assert.equal(closes[0][0], 1003);
  assert.doesNotThrow(() => socket.emit('error', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })));
});

test('broker rejects failed command sends immediately and clears pending requests', async () => {
  const broker = new StreamBroker({ secret: 'test-secret', log: () => {} });
  broker.workers.set('one', { socket: { readyState: WebSocket.OPEN,
    send: (_payload, callback) => callback(new Error('connection reset')) } });
  await assert.rejects(broker.request('list-channels', {}, 'one'), /command delivery failed/);
  assert.equal(broker.pending.size, 0);
  broker.workers.get('one').socket.send = () => { throw new Error('closed'); };
  await assert.rejects(broker.request('list-channels', {}, 'one'), /command delivery failed/);
  assert.equal(broker.pending.size, 0);
});

test('broker coordinates worker voice statuses and acknowledges cleanup before a worker leaves', async t => {
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', log: () => {} });
  await once(broker.start(), 'listening');
  const guildId = '555555555555555555', channelId = '666666666666666666';
  let channelStatus = 'Original';
  const manager = { deriveVoiceChannelStatus: false, client: { user: { id: '111111111111111111' } },
    config: { dashboardAccessCode: 'abcdef' },
    status: () => ({ guildId, channelId, voiceJoinedAt: 1, alive: true, inChannel: true, current: { title: 'Movie' } }) };
  const worker = new StreamBrokerClient({ url: `ws://127.0.0.1:${broker.port}`, secret: 'test-secret', workerId: 'one',
    streamManager: manager, log: () => {}, control: { execute: async (operation, payload) => {
      if (operation === 'apply-voice-channel-status') {
        const previous = channelStatus;
        channelStatus = payload.value;
        return { ok: true, previous };
      }
      return { ok: true, availableChannels: [] };
    } } });
  t.after(async () => { worker.close(); await broker.close(); });
  worker.start();
  await until(() => broker.getWorker('one'));
  assert.equal(channelStatus, 'Original');
  manager.deriveVoiceChannelStatus = true;
  worker._publishStatus();
  await until(() => channelStatus === '📺 Movie');
  assert.equal(broker.getWorker('one').deriveVoiceChannelStatus, true);
  await worker.releaseVoiceStatus({ guildId, channelId });
  assert.equal(channelStatus, 'Original');
  assert.equal(broker.getWorker('one').status.alive, true);
  worker._publishStatus();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(channelStatus, 'Original');
});
