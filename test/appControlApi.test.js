'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { AppApiKeys } = require('../src/appApiKeys');
const { createStreamDashboard } = require('../src/streamDashboard');
const { AppDiagnostics } = require('../src/streambot/appDiagnostics');
const { StreamManager } = require('../src/streambot/streamManager');
const { configureBotMcp } = require('../src/botMcpConfig');

test('keys persist hashed, expire, and revoke immediately', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'app-api-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = Date.now();
  const file = path.join(directory, 'keys.json');
  let store = new AppApiKeys(file, () => now);
  const key = store.create({ name: 'diagnostics', scopes: ['monitoring'], expiresInDays: 1 });
  assert.ok(!readFileSync(file, 'utf8').includes(key.secret));
  assert.ok(!JSON.stringify(store.list()).includes('hash'));
  store = new AppApiKeys(file, () => now);
  assert.equal(store.authenticate(key.secret).id, key.id);
  assert.equal(store.authenticate(key.secret + 'x'), null);
  const other = store.create({ name: 'control', scopes: ['workers'] });
  assert.equal(store.revoke(other.id), true);
  assert.equal(store.authenticate(other.secret), null);
  now += 86400000;
  assert.equal(store.authenticate(key.secret), null);
});

test('API scopes enforce key management, controls and diagnostics independently of frontend', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'app-api-http-'));
  const worker = { id: 'one', capabilities: ['diagnostics'], status: { alive: true, title: 'https://example.com/watch?ApiKey=private' } };
  const calls = [];
  const broker = { defaultWorkerId: 'one', getWorker: id => id === 'one' ? worker : null, listWorkers: () => [worker],
    request: async (operation, payload, id) => { calls.push([operation, payload, id]); return { ok: true, message: 'done', samples: [{ at: 1, metrics: { video_frames_per_second: 30 } }], events: [{ type: 'transport' }] }; } };
  const dashboard = createStreamDashboard({ broker, password: 'admin', client: {}, host: '127.0.0.1', port: 0,
    staticDir: path.join(directory, 'missing'), scheduleFilePath: path.join(directory, 'schedules.json'), log: () => {} });
  dashboard.listen();
  await once(dashboard.server, 'listening');
  t.after(async () => { await dashboard.close(); rmSync(directory, { recursive: true, force: true }); });
  const root = `http://127.0.0.1:${dashboard.server.address().port}`;
  const request = (route, token, method = 'GET', body) => fetch(root + route, { method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const generated = await request('/api/admin/api-keys', 'admin', 'POST', { name: 'capture', scopes: ['monitoring'] });
  assert.equal(generated.status, 201);
  const { key } = await generated.json();
  assert.equal((await request('/api/admin/api-keys', key.secret)).status, 401);
  assert.equal((await request('/api/v1/workers', 'admin')).status, 401);
  const workers = await request('/api/v1/workers', key.secret);
  assert.equal(workers.status, 200);
  assert.ok(!JSON.stringify(await workers.json()).includes('private"'));
  assert.equal((await request('/api/v1/workers/one/actions', key.secret, 'POST', { operation: 'pause' })).status, 403);
  assert.equal(calls.length, 0);
  const playbackResponse = await request('/api/admin/api-keys', 'admin', 'POST', { name: 'player', scopes: ['playback'] });
  const playback = (await playbackResponse.json()).key.secret;
  assert.equal((await request('/api/v1/workers/one/actions', playback, 'POST', { operation: 'pause' })).status, 200);
  assert.equal((await request('/api/v1/workers/one/actions', playback, 'POST', { operation: 'set-video-quality', height: 1080, bitrateKbps: 8000 })).status, 403);
  assert.equal((await request('/api/v1/workers/one/metrics', playback)).status, 403);
  assert.equal((await request('/api/v1/workers/one/diagnostics', key.secret, 'POST', { durationSec: 10 })).status, 200);
  const metrics = await request('/api/v1/workers/one/metrics', key.secret);
  assert.equal((await metrics.json()).samples[0].metrics.video_frames_per_second, 30);
  assert.equal((await request('/api/v1/workers/one/diagnostics', key.secret, 'DELETE')).status, 200);
  assert.deepEqual(calls.map(call => call[0]), ['pause', 'diagnostics-start', 'diagnostics-read', 'diagnostics-stop']);
  assert.equal((await request('/api/v1/workers/one/benchmark', key.secret, 'POST', { itemId: '734e8b50b9404c54f2f39d7acd7fe0af', stage: 'decode' })).status, 409);
  worker.capabilities.push('benchmark-stages');
  assert.equal((await request('/api/v1/workers/one/benchmark', key.secret, 'POST', { source: 'http://jellyfin.local/Items/734e8b50b9404c54f2f39d7acd7fe0af/Download', stage: 'read' })).status, 403);
  assert.equal((await request('/api/v1/workers/one/benchmark', key.secret, 'POST', { itemId: '734e8b50b9404c54f2f39d7acd7fe0af', stage: 'decode' })).status, 200);
  assert.equal(calls.at(-1)[0], 'diagnostics-benchmark');
  assert.equal((await request(`/api/admin/api-keys/${key.id}`, 'admin', 'DELETE')).status, 200);
  assert.equal((await request('/api/v1/workers', key.secret)).status, 401);
});

test('capture attaches to running producer with OTLP disabled and detaches on stop', async () => {
  const manager = new StreamManager({ token: 'test' }, null, {});
  const command = new EventEmitter();
  command.process = { exitCode: null };
  const ws = new EventEmitter();
  const flags = [];
  const piece = { command, control: new AbortController(), queueId: 'episode', sourceKind: 'jellyfin', output: { readableLength: 100, takeByteCounts: () => ({ window: 100, total: 100 }) } };
  manager.voiceLink = { pipeline: { activeWriter: piece, feeder: { setDiagnostics: enabled => flags.push(enabled), rtcBytesSent: 100 } },
    streamer: { voiceConnection: { streamConnection: { ws } } } };
  assert.equal(manager.metricSink, null);
  assert.equal(manager.appDiagnostics.start({ durationSec: 5, sampleMs: 250 }).ok, true);
  command.emit('progress', { frames: 30 });
  command.emit('stderr', 'frame= 30 fps=30 dup=6 drop=2');
  piece.telemetry.tick();
  const data = manager.appDiagnostics.read();
  assert.equal(data.samples[0].metrics.ffmpeg_duplicate_frames, 6);
  assert.equal(data.samples[0].metrics.ffmpeg_dropped_frames, 2);
  assert.equal(data.samples[0].itemId, 'episode');
  assert.equal(ws.listenerCount('close'), 1);
  manager.appDiagnostics.stop();
  assert.deepEqual(flags, [true, false]);
  assert.equal(command.listenerCount('progress'), 0);
  assert.equal(ws.listenerCount('close'), 0);
  assert.equal(piece.telemetry, null);
});

test('capture is bounded and refuses overlapping captures', () => {
  const diagnostics = new AppDiagnostics(() => {});
  assert.equal(diagnostics.start({ durationSec: 5 }).ok, true);
  assert.equal(diagnostics.start().ok, false);
  for (let i = 0; i < 1500; i++) diagnostics.record({ valid: i, invalid: 'secret' });
  for (let i = 0; i < 300; i++) diagnostics.event('test');
  diagnostics.stop();
  assert.equal(diagnostics.read().samples.length, 1200);
  assert.equal(diagnostics.read().events.length, 200);
  assert.equal(diagnostics.read().samples.at(-1).metrics.invalid, undefined);
});

test('Discord API command registry can be used without OAuth', () => {
  const tool = configureBotMcp({ controlOnly: true, env: { MCP_DISCORD_GUILD_ID: '111111111111111111',
    MCP_DISCORD_USER_ID: '222222222222222222' }, partyManager: { config: {} }, broker: {}, schedules: {}, getClient: () => ({}) });
  assert.ok(tool.commands.some(item => item.command === 'create-channel'));
  assert.ok(tool.commands.some(item => item.command === 'queue-jellyfin'));
});

test('API capture and playback control traverse the actual worker broker connection', async t => {
  const { StreamBroker } = require('../src/streamBroker');
  const { StreamBrokerClient } = require('../src/streambot/brokerClient');
  const { StreamControl } = require('../src/streambot/control');
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'broker-test', defaultWorkerId: 'one', log: () => {} });
  await once(broker.start(), 'listening');
  const manager = new StreamManager({ user: { id: '123456789012345678' }, token: 'test' }, null, { dashboardAccessCode: 'abcdef' });
  const control = new StreamControl({ client: manager.client, streamManager: manager, config: {} });
  control.channelDiscovery.list = async () => ({ ok: true, availableChannels: [] });
  let paused = false;
  manager.pause = async () => { paused = true; return { ok: true }; };
  const worker = new StreamBrokerClient({ url: `ws://127.0.0.1:${broker.port}`, secret: 'broker-test',
    workerId: 'one', control, streamManager: manager, log: () => {} });
  const dashboard = createStreamDashboard({ broker, password: 'admin', client: { users: { cache: new Map() }, guilds: { cache: new Map() } },
    host: '127.0.0.1', port: 0, log: () => {} });
  t.after(async () => { manager.appDiagnostics.stop(); worker.close(); await broker.close(); await dashboard.close(); });
  dashboard.listen();
  await once(dashboard.server, 'listening');
  worker.start();
  for (let i = 0; i < 100 && !broker.getWorker('one'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(broker.getWorker('one')?.capabilities.includes('diagnostics'));
  const root = `http://127.0.0.1:${dashboard.server.address().port}`;
  const request = (route, token, method = 'GET', body) => fetch(root + route, { method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const keyResponse = await request('/api/admin/api-keys', 'admin', 'POST', { name: 'harness', scopes: ['monitoring', 'playback'] });
  const { key } = await keyResponse.json();
  assert.equal((await request('/api/v1/workers/one/actions', key.secret, 'POST', { operation: 'pause' })).status, 200);
  assert.equal(paused, true);
  assert.equal((await request('/api/v1/workers/one/diagnostics', key.secret, 'POST', { durationSec: 5, sampleMs: 250 })).status, 200);
  assert.equal(manager.appDiagnostics.active, true);
  manager.appDiagnostics.record({ ffmpeg_frames_per_second: 30 });
  const result = await (await request('/api/v1/workers/one/metrics', key.secret)).json();
  assert.equal(result.samples[0].metrics.ffmpeg_frames_per_second, 30);
  assert.equal((await request('/api/v1/workers/one/diagnostics', key.secret, 'DELETE')).status, 200);
  assert.equal(manager.appDiagnostics.active, false);
});

test('Jellyfin benchmark stages isolate input, GPU filters, and alternate audio', () => {
  const { benchmarkOptions, benchmarkDownloadUrl, benchmarkArgs } = require('../src/streambot/jellyfinBenchmark');
  const itemId = '734e8b50b9404c54f2f39d7acd7fe0af';
  const input = `http://jellyfin.local:8096/Items/${itemId}/Download?ApiKey=test`;
  assert.equal(benchmarkDownloadUrl(input, itemId), input);
  assert.equal(benchmarkDownloadUrl('file:///etc/passwd'), null);
  assert.equal(benchmarkDownloadUrl(input + '&other=true'), null);
  assert.equal(benchmarkDownloadUrl(input, 'other'), null);
  assert.equal(benchmarkOptions({ stage: 'arbitrary' }), null);
  assert.equal(benchmarkOptions({ durationSec: 16 }), null);
  const config = { videoEncoder: 'vaapi', hardwareDecode: true };
  const args = (stage, audioIndex = 0) => benchmarkArgs({ input, config,
    options: benchmarkOptions({ stage, audioIndex }), scaleFilter: 'scale_vaapi=w=1920:h=1080:format=nv12' });
  assert.ok(args('read').includes('copy'));
  assert.ok(!args('read').includes('-hwaccel'));
  assert.ok(args('decode').includes('vaapi'));
  assert.ok(!args('decode').includes('-vf'));
  assert.ok(args('scale').includes('scale_vaapi=w=1920:h=1080:format=nv12'));
  assert.ok(args('scale').includes('wrapped_avframe'));
  assert.ok(args('audio', 2).includes('0:a:2'));
  assert.ok(!args('audio', 2).includes('-hwaccel'));
});
