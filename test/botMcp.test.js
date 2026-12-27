'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createBotMcp, createOAuthIntrospectionAuthenticator } = require('../src/botMcp');
const { configureBotMcp } = require('../src/botMcpConfig');

test('MCP requires complete configuration and is disabled by default', () => {
  assert.equal(configureBotMcp({ env: {} }), null);
  assert.throws(() => configureBotMcp({ env: { MCP_ENABLED: 'true' } }));
});

test('OAuth discovery, scoped authentication and validation gate MCP tool execution', async t => {
  const resourceUrl = 'https://bot.example/mcp';
  const issuer = 'https://auth.example';
  const claims = { active: true, exp: Math.floor(Date.now() / 1000) + 60,
    aud: [resourceUrl], sub: 'operator', scope: 'bot:control' };
  const authenticate = createOAuthIntrospectionAuthenticator({
    introspectionUrl: issuer + '/introspect', clientId: 'client', clientSecret: 'secret',
    resource: resourceUrl, subject: 'operator', scope: 'bot:control',
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      const token = new URLSearchParams(options.body).get('token');
      return { ok: true, json: async () => token === 'valid' ? claims :
        { ...claims, [token === 'subject' ? 'sub' : token === 'expired' ? 'exp' : token === 'scope' ? 'scope' : 'aud']: 'invalid' } };
    }
  });
  let executions = 0;
  const mcp = createBotMcp({ authenticate, resourceUrl, scope: 'bot:control', authorizationServers: [issuer],
    tools: [{ name: 'mutate', inputSchema: { type: 'object', properties: { value: { type: 'boolean' } },
      additionalProperties: false, required: ['value'] }, handler: () => ({ executions: ++executions }) }] });
  const server = createServer((req, res) => { void mcp.handle(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const meta = await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.deepEqual(meta.authorization_servers, [issuer]);
  assert.deepEqual(meta.scopes_supported, ['bot:control']);
  const call = (method, params, token, headers = {}) => fetch(base + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  const params = { name: 'mutate', arguments: { value: true } };
  for (const token of [undefined, 'wrong-audience', 'subject', 'scope', 'expired']) {
    const result = await call('tools/call', params, token);
    assert.equal(result.status, 401);
    assert.match(result.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  }
  assert.equal((await call('tools/call', params, 'valid', { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await (await call('tools/call', { ...params, arguments: { value: 'true' } }, 'valid')).json()).error.code, -32602);
  assert.equal(executions, 0);
  const init = await (await call('initialize', { protocolVersion: '2025-11-25' }, 'valid')).json();
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const listed = await (await call('tools/list', {}, 'valid')).json();
  assert.equal(listed.result.tools[0].name, 'mutate');
  assert.equal('handler' in listed.result.tools[0], false);
  await call('tools/call', params, 'valid');
  assert.equal(executions, 1);
});

test('configured MCP publishes standalone search-content and discord-control', async () => {
  const { Readable } = require('node:stream');
  const resource = 'https://bot.example/mcp';
  const mcp = configureBotMcp({
    env: { MCP_ENABLED: 'true', MCP_DISCORD_GUILD_ID: '123456789012345678',
      MCP_DISCORD_USER_ID: '234567890123456789', MCP_RESOURCE_URL: resource,
      MCP_OAUTH_ISSUER: 'https://auth.example', MCP_OAUTH_INTROSPECTION_URL: 'https://auth.example/introspect',
      MCP_OAUTH_CLIENT_ID: 'id', MCP_OAUTH_CLIENT_SECRET: 'secret', MCP_OAUTH_SUBJECT: 'operator' },
    getClient: () => ({}), partyManager: { config: {} }, broker: {}, schedules: {},
    fetchImpl: async () => ({ ok: true, json: async () => ({
      active: true, exp: Date.now() / 1000 + 60, aud: resource, sub: 'operator', scope: 'bot:control'
    }) })
  });
  const request = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))]);
  Object.assign(request, { url: '/mcp', method: 'POST',
    headers: { authorization: 'Bearer token', 'content-type': 'application/json' } });
  let response;
  const handled = await mcp.handle(request, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) { response = JSON.parse(body); }
  });
  assert.equal(handled, true);
  assert.deepEqual(response.result.tools.map(tool => tool.name), ['discord-control', 'search-content']);
  const search = response.result.tools[1];
  assert.doesNotMatch(search.description, /jellyfin|youtube/i);
  assert.deepEqual(search.inputSchema.properties.type.enum, ['static-content', 'playlist']);
  assert.equal(search.annotations.readOnlyHint, true);
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.deepEqual(Object.keys(search.inputSchema.properties), ['query', 'type']);
  assert.deepEqual(response.result.tools[0].inputSchema.properties.command.enum, [
    'list', 'party-create', 'move', 'party-split',
    'search-members', 'set-member-nickname', 'disconnect-member', 'list-roles', 'move-role', 'create-role', 'edit-role', 'delete-role', 'assign-role', 'remove-role',
    'list-channels', 'create-channel', 'edit-channel', 'delete-channel', 'send-message', 'set-bot-nickname',
    'join', 'pause', 'resume', 'skip', 'stop', 'play', 'queue', 'queue-list', 'queue-reorder', 'queue-remove', 'set-music-mode', 'jellyfin-search', 'queue-jellyfin', 'list-stream-workers', 'list-stream-schedules',
    'schedule-stream', 'cancel-stream-schedule', 'sharetv-create-link', 'sharetv-schedule-hint', 'sharetv-catalog'
  ]);
});

test('configured MCP joins the operator in an allowed server visible only to the selected worker', async () => {
  const { Readable } = require('node:stream');
  const resource = 'https://bot.example/mcp';
  const home = '123456789012345678', external = '234567890123456789';
  const userId = '345678901234567890', channelId = '456789012345678901';
  const other = '567890123456789012';
  const calls = [];
  let operatorGuild = external;
  const mcp = configureBotMcp({
    env: { MCP_ENABLED: 'true', MCP_DISCORD_GUILD_ID: home, MCP_DISCORD_USER_ID: userId,
      STREAM_DASHBOARD_SERVER_IDS: external, MCP_RESOURCE_URL: resource,
      MCP_OAUTH_ISSUER: 'https://auth.example', MCP_OAUTH_INTROSPECTION_URL: 'https://auth.example/introspect',
      MCP_OAUTH_CLIENT_ID: 'id', MCP_OAUTH_CLIENT_SECRET: 'secret', MCP_OAUTH_SUBJECT: 'operator' },
    getClient: () => ({ isReady: () => true, guilds: { cache: new Map() } }),
    partyManager: { config: {} }, schedules: {},
    broker: {
      getWorker: () => ({ capabilities: ['operator-voice', 'scoped-stream-control', 'scoped-move'],
        availableChannels: [{ guildId: external, id: channelId }] }),
      request: async (operation, payload, workerId) => {
        calls.push({ operation, payload, workerId });
        return operation === 'operator-voice' ? { ok: true, guildId: operatorGuild, channelId } : { ok: true };
      }
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({
      active: true, exp: Date.now() / 1000 + 60, aud: resource, sub: 'operator', scope: 'bot:control'
    }) })
  });
  async function join() {
    const request = Readable.from([Buffer.from(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'discord-control', arguments: { command: 'join', arguments: { workerId: 'one' } } }
    }))]);
    Object.assign(request, { url: '/mcp', method: 'POST',
      headers: { authorization: 'Bearer token', 'content-type': 'application/json' } });
    let response;
    await mcp.handle(request, {
      writeHead(status) { assert.equal(status, 200); },
      end(body) { response = JSON.parse(body); }
    });
    return response.result;
  }
  assert.deepEqual(JSON.parse((await join()).content[0].text), { ok: true, guildId: external, channelId });
  assert.deepEqual(calls.map(call => call.operation), ['operator-voice', 'join']);
  const lookup = calls.find(call => call.operation === 'operator-voice');
  assert.equal(lookup.workerId, 'one');
  assert.equal(lookup.payload.userId, userId);
  assert.deepEqual(lookup.payload.guildIds, [home, external]);
  assert.deepEqual(calls.at(-1).payload.expectedVoice, {
    idle: true, guildId: external, channelId, operatorUserId: userId,
    operatorGuildId: external, operatorChannelId: channelId
  });
  operatorGuild = other;
  assert.equal((await join()).isError, true);
  assert.equal(calls.filter(call => call.operation === 'join').length, 1);
});

test('worker discovery lists and authorizes named and friend destinations without the primary guild', async () => {
  const { Readable } = require('node:stream');
  const home = '123456789012345678', external = '234567890123456789';
  const channelId = '456789012345678901', userId = '345678901234567890';
  const targetUserId = '567890123456789012', resource = 'https://bot.example/mcp';
  const calls = [];
  let stale = false, privateDestination = false;
  const worker = { id: 'one', capabilities: ['operator-channels', 'scoped-stream-control'], status: {}, availableChannels: [] };
  const mcp = configureBotMcp({
    env: { MCP_ENABLED: 'true', MCP_DISCORD_GUILD_ID: home, MCP_DISCORD_USER_ID: userId,
      MCP_RESOURCE_URL: resource, MCP_OAUTH_ISSUER: 'https://auth.example',
      MCP_OAUTH_INTROSPECTION_URL: 'https://auth.example/introspect', MCP_OAUTH_CLIENT_ID: 'id',
      MCP_OAUTH_CLIENT_SECRET: 'secret', MCP_OAUTH_SUBJECT: 'operator' },
    getClient: () => ({ isReady: () => false, guilds: { cache: new Map() } }), partyManager: { config: {} }, schedules: {},
    broker: { getWorker: () => worker, listWorkers: () => [worker], request: async (operation, payload) => {
      calls.push({ operation, payload });
      if (operation === 'operator-channels' && (privateDestination || (stale && !payload.refresh))) return { ok: true, cached: stale && !payload.refresh, availableChannels: [] };
      return operation === 'operator-channels' ? { ok: true, cached: false, availableChannels: [{ id: channelId, guildId: external, name: 'Friends', guildName: 'Other', members: ['private'] }],
        ...([targetUserId, userId].includes(payload.targetUserId) ? { targetVoice: { guildId: external, channelId } } : {}) } : { ok: true };
    } }, fetchImpl: async () => ({ ok: true, json: async () => ({ active: true, exp: Date.now() / 1000 + 60, aud: resource, sub: 'operator', scope: 'bot:control' }) })
  });
  async function invoke(command, args) {
    const request = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'discord-control', arguments: { command, arguments: args } } }))]);
    Object.assign(request, { url: '/mcp', method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' } });
    let response;
    await mcp.handle(request, { writeHead(status) { assert.equal(status, 200); }, end(body) { response = JSON.parse(body); } });
    return response.result;
  }
  let result = await invoke('list-stream-workers', { workerId: 'one', refresh: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text).workers[0].channels, [{ id: channelId, name: 'Friends', guildId: external, guildName: 'Other' }]);
  assert.deepEqual(calls[0].payload, { userId, refresh: true });
  calls.length = 0;
  result = await invoke('join', { workerId: 'one', guildId: external, channelId });
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  assert.deepEqual(calls.map(call => call.operation), ['operator-channels', 'join']);
  assert.equal(calls[1].payload.expectedVoice.operatorMustBePresent, false);
  calls.length = 0;
  result = await invoke('join', { workerId: 'one', targetUserId });
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  assert.deepEqual(calls.map(call => call.operation), ['operator-channels', 'join']);
  assert.equal(calls[0].payload.targetUserId, targetUserId);
  assert.equal(calls[1].payload.expectedVoice.targetUserId, targetUserId);
  calls.length = 0;
  result = await invoke('join', { workerId: 'one' });
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  assert.equal(calls[0].payload.targetUserId, userId);
  assert.equal(calls[1].payload.expectedVoice.targetUserId, userId);
  stale = true;
  for (const args of [{ guildId: external, channelId }, { targetUserId }, {}]) {
    calls.length = 0;
    result = await invoke('join', { workerId: 'one', ...args });
    assert.equal(JSON.parse(result.content[0].text).ok, true);
    assert.deepEqual(calls.map(call => call.operation), ['operator-channels', 'operator-channels', 'join']);
    assert.equal(calls[1].payload.refresh, true);
  }
  stale = false; privateDestination = true;
  calls.length = 0;
  result = await invoke('join', { workerId: 'one', guildId: external, channelId });
  assert.equal(result.isError, true);
  assert.deepEqual(calls.map(call => call.operation), ['operator-channels']);
  privateDestination = false;
  result = await invoke('join', { workerId: 'one', targetUserId, guildId: external, channelId });
  assert.equal(result.isError, true);
  result = await invoke('join', { workerId: 'one', guildId: external, channelId: '678901234567890123' });
  assert.equal(result.isError, true);
});
