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

test('configured MCP publishes exactly discord-control and all twenty-two subcommands', async () => {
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
  assert.deepEqual(response.result.tools.map(tool => tool.name), ['discord-control']);
  assert.deepEqual(response.result.tools[0].inputSchema.properties.command.enum, [
    'list', 'party-create', 'move', 'party-split', 'join', 'pause', 'resume', 'skip', 'stop', 'play', 'queue', 'queue-list', 'queue-reorder', 'queue-remove', 'set-music-mode', 'list-stream-workers', 'list-stream-schedules',
    'schedule-stream', 'cancel-stream-schedule', 'sharetv-create-link', 'sharetv-schedule-hint', 'sharetv-catalog'
  ]);
});
