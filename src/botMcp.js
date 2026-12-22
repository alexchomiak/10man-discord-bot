'use strict';
const { timingSafeEqual } = require('node:crypto');
const { PartyError } = require('./partyManager');
const VERSION = '2025-06-18';
function matchesSchema(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.oneOf && schema.oneOf.filter(branch => matchesSchema(value, branch)).length !== 1) return false;
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        (schema.required || []).every(key => Object.hasOwn(value, key)) &&
        Object.keys(value).every(key => Object.hasOwn(schema.properties || {}, key) ?
          matchesSchema(value[key], schema.properties[key]) : schema.additionalProperties !== false);
    case 'array':
      return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
        value.length <= (schema.maxItems ?? Infinity) && (!schema.uniqueItems || new Set(value).size === value.length) &&
        value.every(item => matchesSchema(item, schema.items));
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0) &&
        value.length <= (schema.maxLength ?? Infinity) && (!schema.pattern || new RegExp(schema.pattern).test(value));
    case 'boolean': return typeof value === 'boolean';
    case 'integer':
      return Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    default: return false;
  }
}
const equal = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function createBotMcp({ token, tools = [], path = '/mcp', resourceUrl, scope,
  authorizationServers = [], authenticate, maxBodyBytes = 65536 } = {}) {
  if (!token && !authenticate) throw new Error('MCP authentication is required.');
  const registry = new Map(tools.map(tool => [tool.name, tool]));
  function reply(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  }
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const metadataPath = '/.well-known/oauth-protected-resource' + path;
    if (url.pathname === metadataPath && resourceUrl && authorizationServers.length) {
      if (req.method !== 'GET') {
        reply(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' }); return true;
      }
      reply(res, 200, { resource: resourceUrl, authorization_servers: authorizationServers,
        bearer_methods_supported: ['header'], ...(scope ? { scopes_supported: [scope] } : {}) });
      return true;
    }
    if (url.pathname !== path) return false;
    if (req.headers.origin && (!resourceUrl || req.headers.origin !== new URL(resourceUrl).origin)) {
      reply(res, 403, { error: 'Origin not allowed' }); return true;
    }
    if (req.headers['mcp-protocol-version'] && !['2025-06-18', '2025-11-25'].includes(req.headers['mcp-protocol-version'])) {
      reply(res, 400, { error: 'Unsupported MCP protocol version' }); return true;
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    let principal = null;
    try { principal = authenticate ? await authenticate(req) : bearer && equal(bearer, token) ? {} : null; }
    catch { /* Authentication failures never dispatch tools. */ }
    if (!principal) {
      const challenge = resourceUrl && authorizationServers.length
        ? `Bearer resource_metadata="${new URL(metadataPath, resourceUrl).href}"${scope ? `, scope="${scope}"` : ''}` : 'Bearer';
      reply(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': challenge });
      return true;
    }
    if (req.method !== 'POST') {
      reply(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return true;
    }
    if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      reply(res, 415, { error: 'Expected application/json' }); return true;
    }
    let message;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBodyBytes) { reply(res, 413, { error: 'Request too large' }); return true; }
        chunks.push(chunk);
      }
      message = JSON.parse(Buffer.concat(chunks).toString());
    } catch { reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return true; }
    const id = message?.id;
    const fail = (code, text) => reply(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message: text } });
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
      fail(-32600, 'Invalid Request'); return true;
    }
    if (id === undefined) { reply(res, 202); return true; }
    let result;
    switch (message.method) {
      case 'initialize':
        result = { protocolVersion: ['2025-06-18', '2025-11-25'].includes(message.params?.protocolVersion) ? message.params.protocolVersion : VERSION, capabilities: { tools: {} },
          serverInfo: { name: 'chomirack', version: '1.0.0' } }; break;
      case 'ping': result = {}; break;
      case 'tools/list':
        result = { tools: tools.map(({ handler, ...descriptor }) => descriptor) }; break;
      case 'tools/call': {
        const tool = registry.get(message.params?.name);
        if (!tool) { fail(-32602, 'Unknown tool'); return true; }
        const args = message.params?.arguments ?? {};
        if (!matchesSchema(args, tool.inputSchema)) { fail(-32602, 'Invalid arguments'); return true; }
        try {
          const output = await tool.handler(args, principal);
          result = { content: [{ type: 'text', text: JSON.stringify(output ?? null) }] };
        } catch (error) {
          result = { isError: true, content: [{ type: 'text', text: error instanceof PartyError ? error.message :
            'Command failed. Check the supplied arguments, bot permissions and service availability.' }] };
        }
        break;
      }
      default: fail(-32601, 'Method not found'); return true;
    }
    reply(res, 200, { jsonrpc: '2.0', id, result });
    return true;
  }
  return { handle, close() {} };
}
function createOAuthIntrospectionAuthenticator({ introspectionUrl, clientId, clientSecret, resource, issuer, subject, scope, fetchImpl = fetch }) {
  if (!subject || !scope || !clientId || !clientSecret) throw new Error('Incomplete MCP OAuth configuration.');
  if (new URL(introspectionUrl).protocol !== 'https:' || new URL(resource).protocol !== 'https:') throw new Error('MCP OAuth requires HTTPS.');
  return async req => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token || token.length > 8192) return null;
    const response = await fetchImpl(introspectionUrl, { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(encodeURIComponent(clientId) + ':' + encodeURIComponent(clientSecret)).toString('base64') },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString() });
    if (!response.ok) return null;
    const data = await response.json();
    const audiences = Array.isArray(data.aud) ? data.aud : [data.aud];
    if (data.active !== true || !Number.isFinite(data.exp) || data.exp <= Date.now() / 1000 ||
        (data.nbf !== undefined && (!Number.isFinite(data.nbf) || data.nbf > Date.now() / 1000)) ||
        (issuer && data.iss !== undefined && data.iss !== issuer) ||
        !audiences.includes(resource) || data.sub !== subject ||
        !String(data.scope || '').split(/\s+/).includes(scope)) return null;
    return { subject: data.sub };
  };
}
module.exports = { createBotMcp, createOAuthIntrospectionAuthenticator, matchesSchema };
