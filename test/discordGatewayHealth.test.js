'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { watchDiscordGateway } = require('../src/discordGatewayHealth');

test('Gateway watchdog tolerates reconnects, detects a stuck session once and disposes listeners', () => {
  const client = new EventEmitter();
  let ready = false, time = 0, tick, restarts = 0, cleared = false;
  client.isReady = () => ready;
  const stop = watchDiscordGateway(client, {
    onStalled: () => restarts++, log() {}, timeoutMs: 100,
    now: () => time, setIntervalFn(fn) { tick = fn; return {}; },
    clearIntervalFn() { cleared = true; }
  });
  assert.doesNotThrow(() => client.emit('error', new Error('Gateway connection failed')));
  client.emit('shardError', new Error('temporary'), 0);
  time = 90; tick(); assert.equal(restarts, 0);
  ready = true; tick();
  // SDK isReady may remain true after a disconnect. Shard events take priority.
  client.emit('shardDisconnect', { code: 1006 }, 0);
  time = 180; tick(); assert.equal(restarts, 0);
  time = 191; tick(); tick(); assert.equal(restarts, 1);
  stop();
  assert.equal(cleared, true);
  assert.equal(client.listenerCount('error'), 0);
  time = 999; tick(); assert.equal(restarts, 1);
});

test('failed startup retries a fresh client with bounded backoff and cancellation', async () => {
  const { loginDiscordWithRetry } = require('../src/discordGatewayHealth');
  const configured = [], clients = [], delays = [];
  let pending, destroyed = 0;
  function createClient() {
    const client = { login: async () => { throw Object.assign(new Error('DNS'), { code: 'EAI_AGAIN' }); }, destroy: async () => { destroyed++; } };
    clients.push(client); return client;
  }
  const stop = loginDiscordWithRetry({ initialClient: createClient(), createClient,
    configure: client => configured.push(client), token: 'test', onStalled() {}, log() {}, watch: () => () => {},
    setTimeoutFn(fn, delay) { pending = fn; delays.push(delay); return fn; },
    clearTimeoutFn() { pending = null; }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(configured.length, 1);
  pending(); await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(configured[0], configured[1]);
  assert.deepEqual(delays, [1000, 2000]);
  await stop(); assert.equal(pending, null); assert.equal(destroyed, 1);
});

test('real SDK DNS login rejection destroys only that client while broker and HTTP keep serving', async t => {
  const { Client } = require('discord.js');
  const http = require('node:http');
  const { once } = require('node:events');
  const { StreamBroker } = require('../src/streamBroker');
  const { loginDiscordWithRetry } = require('../src/discordGatewayHealth');
  const broker = new StreamBroker({ host: '127.0.0.1', port: 0, secret: 'test-secret', log() {} });
  broker.start();
  await once(broker.server, 'listening');
  t.after(() => broker.close());
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ workers: broker.listWorkers().length })));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const clients = [];
  let retry, configured;
  function createClient() {
    const client = new Client({ intents: [] });
    if (!clients.length) {
      client.rest.get = async () => { throw Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' }); };
    } else {
      client.ws.connect = async () => {};
    }
    clients.push(client);
    return client;
  }
  const stop = loginDiscordWithRetry({ initialClient: createClient(), createClient, token: 'test',
    configure(client) { configured = client; }, onStalled() {}, log() {},
    setTimeoutFn(fn) { retry = fn; return fn; }, clearTimeoutFn() { retry = null; }
  });
  t.after(stop);
  for (let i = 0; i < 50 && !retry; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(typeof retry, 'function');
  assert.equal(clients[0].ws.destroyed, true, 'real Client.login catch destroys the failed SDK instance');
  assert.equal(broker.server.address().port > 0, true);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { workers: 0 });
  retry();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(configured, clients[1]);
  assert.equal(clients[1].ws.destroyed, false);
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/`)).status, 200);
});
