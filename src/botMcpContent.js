'use strict';

const { randomUUID } = require('node:crypto');
const { PartyError } = require('./partyManager');
const { isJellyfinId } = require('./jellyfinCatalog');
const { searchDescription } = require('./searchDescription');
const { searchYoutube, mediaUrl } = require('./youtubeSearch');

const TTL = 30 * 60 * 1000;

function display(value, max) {
  return String(value || '')
    .replace(/(?:[a-z][\w+.-]*:\/\/|www\.|\b(?:[\w-]+\.)+[a-z]{2,}\/|jellyfin:)\S+/gi, '')
    .replace(/\b[0-9a-f]{32}\b/gi, '')
    .replace(/\b(?:api[_-]?key|token|authorization)\s*[:=]\s*\S+/gi, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

function createContentSearch({ origin, jellyfin, youtube = searchYoutube, now = Date.now }) {
  const prefix = origin + '/content/';
  const host = new URL(origin).host;
  const mappings = new Map();
  let cleanup;

  function prune() {
    const time = now();
    for (const [url, entry] of mappings) {
      if (entry.until > time) break;
      mappings.delete(url);
    }
  }

  async function search({ query, type = 'all' }, principal) {
    const text = query.trim();
    if (text.length < 2 || text.length > 120 || text.includes('\0')) throw new PartyError('Enter a search query of 2–120 characters.');
    const tasks = [async () => (await youtube(text, { type }))
      .map(item => [item, mediaUrl(item.id, item.type)])
      .filter(([, url]) => url)];
    if (jellyfin?.enabled) tasks.push(async () => (await jellyfin.search(text, { type }))
      .filter(item => ['Movie', 'Episode', 'Playlist'].includes(item.type) && isJellyfinId(item.id))
      .map(item => [{ ...item, type: item.type === 'Playlist' ? 'playlist' : 'static-content' }, { itemId: item.id }]));
    const results = await Promise.allSettled(tasks.map(task => task()));
    const lists = results.filter(r => r.status === 'fulfilled').map(r => r.value.filter(([item]) => type === 'all' || (item.type || 'static-content') === type).slice(0, 10));
    if (!lists.some(list => list.length) && lists.length !== tasks.length) throw new PartyError('Content search is unavailable. Try again.');
    prune();
    const size = lists.reduce((count, list) => count + list.length, 0);
    if (mappings.size + size > 10000) throw new PartyError('Content search is busy. Try again later.');
    if (size && !cleanup) {
      cleanup = setInterval(() => {
        prune();
        if (!mappings.size) {
          clearInterval(cleanup);
          cleanup = null;
        }
      }, 60000);
      cleanup.unref();
    }
    const until = now() + TTL;
    const query_results = [];
    for (let i = 0; i < 10; i++) {
      for (const list of lists) {
        if (!list[i]) continue;
        const [item, source] = list[i];
        const url = prefix + randomUUID();
        mappings.set(url, { source, until, subject: principal?.subject });
        const result = { type: item.type === 'playlist' ? 'playlist' : 'static-content', title: display(item.title === 'YouTube video' ? '' : item.title, 300) || 'Untitled', url,
          description: display(searchDescription(item.description || item.overview, 400), 400),
          durationSec: Number.isFinite(item.durationSec) ? item.durationSec : null };
        if (item.seriesTitle) result.seriesTitle = display(item.seriesTitle, 200);
        for (const key of ['year', 'seasonNumber', 'episodeNumber']) {
          if (Number.isInteger(item[key])) result[key] = item[key];
        }
        query_results.push(result);
      }
    }
    return { query_results };
  }

  function resolve(value, principal) {
    const source = value.trim();
    let url;
    try { url = new URL(source); } catch { return source; }
    if (!source.startsWith(prefix) && !(url.host === host && url.pathname.startsWith('/content/'))) return source;
    const entry = mappings.get(source);
    if (!entry || entry.until <= now() || entry.subject !== principal?.subject) throw new PartyError('Invalid or expired content link. Run search-content again.');
    return entry.source;
  }

  const tool = {
    name: 'search-content',
    description: 'Search the content server for videos, movies, episodes, and playlists. Omit type to search both formats. Use the returned URLs with discord-control play or queue.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 2, maxLength: 120 },
      type: { type: 'string', enum: ['static-content', 'playlist'] } },
      required: ['query'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    handler: search
  };
  return { tool, resolve };
}

module.exports = { createContentSearch, display };
