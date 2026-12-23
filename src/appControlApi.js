'use strict';

const { matchesSchema } = require('./botMcp');
const { PartyError } = require('./partyManager');

const PLAYBACK = new Set(['play', 'queue-jellyfin', 'skip', 'scrub', 'seek', 'pause', 'resume', 'catchup', 'toggle-overlay', 'toggle-music-mode', 'reorder', 'remove-queued', 'clear-queue']);
const WORKERS = new Set(['join', 'move', 'stop', 'set-name', 'set-content-nickname', 'set-voice-channel-status', 'set-content-preview', 'set-queue-limit', 'set-queue-gap', 'set-video-quality']);
const requiredScope = operation => PLAYBACK.has(operation) ? 'playback' : WORKERS.has(operation) ? 'workers' : null;

// Machine responses may include signed media URLs or URLs containing a
// different service's API key. Preserve only public URLs and safe metadata.
function redactApiData(value) {
  if (Array.isArray(value)) return value.map(redactApiData);
  if (typeof value === 'string') return value.replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
    try {
      const url = new URL(raw);
      return url.username || url.password || [...url.searchParams.keys()].some(key => /key|token|auth|sig|credential|policy/i.test(key)) ? '[private URL]' : raw;
    } catch { return '[URL]'; }
  });
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/^(streamUrl|videoUrl|audioUrl|headers|cookies|sourceInput|apiKey|token|password|secret)$/i.test(key))
    .map(([key, item]) => [key, redactApiData(item)]));
}

function routeScope(method, pathname) {
  if (pathname === '/api/state' && method === 'GET') return 'read';
  if (/^\/api\/workers\/[\w-]{1,32}\/(channels|search|jellyfin(?:\/artwork\/[^/]+\/[^/]+\/[^/]+\/[^/]+)?)$/.test(pathname) && ['GET', 'HEAD'].includes(method)) return 'read';
  if (/^\/api\/guilds\/\d{17,20}\/channels$/.test(pathname) && method === 'GET') return 'read';
  if (/^\/api\/workers\/[\w-]{1,32}\/schedules(?:\/[a-f0-9-]{36})?$/.test(pathname) || pathname === '/api/schedules/sharetv-hint') return 'scheduling';
  if (/^\/api\/workers\/[\w-]{1,32}\/actions$/.test(pathname) && method === 'POST') return 'action';
  return null;
}

function commandScope(command) {
  if (['list-stream-workers', 'queue-list', 'jellyfin-search', 'sharetv-catalog', 'sharetv-schedule-hint'].includes(command)) return 'read';
  if (['schedule-stream', 'cancel-stream-schedule', 'list-stream-schedules'].includes(command)) return 'scheduling';
  if (['play', 'queue', 'queue-reorder', 'queue-remove', 'queue-jellyfin', 'set-music-mode', 'pause', 'resume', 'skip'].includes(command)) return 'playback';
  if (['join', 'stop'].includes(command)) return 'workers';
  if (command === 'sharetv-create-link') return 'scheduling';
  return 'discord-admin';
}

function allowed(principal, scope) {
  if (!scope) return false;
  return scope === 'read' ? principal.scopes.length > 0 : principal.scopes.includes(scope);
}

async function executeControl(tool, body, principal) {
  if (!tool || !matchesSchema(body, tool.inputSchema)) throw new PartyError('Unknown command or invalid arguments. See GET /api/v1/commands.');
  if (!allowed(principal, commandScope(body.command))) return { forbidden: true };
  // The MCP play operation can also join an idle worker. Queue is the
  // corresponding operation for a playback-only key.
  if (body.command === 'play' && !allowed(principal, 'workers')) return { forbidden: true };
  return { result: await tool.handler(body, { apiKeyId: principal.id }) };
}

module.exports = { requiredScope, redactApiData, routeScope, commandScope, allowed, executeControl };
