'use strict';

const { presenceText } = require('./streambot/presenceMetadata');
const { searchDescription } = require('./searchDescription');
const MAX_ITEMS = 1000;
const PAGE_SIZE = 100;
const TYPES = new Set(['Movie', 'Series', 'Season', 'Episode', 'Playlist', 'Audio', 'MusicVideo', 'Video']);
function isJellyfinId(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(value);
}
function jellyfinId(value) {
  if (!isJellyfinId(value)) throw new Error('Invalid Jellyfin item ID');
  const id = value.replace(/-/g, '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid Jellyfin item ID');
  return id;
}
const index = value => Number.isInteger(value) && value >= 0 ? value : null;
function catalogItem(raw) {
  if (!raw || !TYPES.has(raw.Type)) throw new Error('Unsupported Jellyfin item');
  const ticks = Number(raw.RunTimeTicks);
  return {
    id: jellyfinId(raw.Id), type: raw.Type,
    title: presenceText(raw.Name).slice(0, 300), year: index(raw.ProductionYear),
    seasonNumber: index(raw.Type === 'Season' ? raw.IndexNumber : raw.ParentIndexNumber),
    episodeNumber: raw.Type === 'Episode' ? index(raw.IndexNumber) : null,
    seriesTitle: presenceText(raw.SeriesName).slice(0, 300),
    durationSec: Number.isFinite(ticks) && ticks > 0 ? Math.round(ticks / 10000000) : null,
    seriesId: raw.SeriesId ? jellyfinId(raw.SeriesId) : null,
    seasonId: raw.SeasonId ? jellyfinId(raw.SeasonId) : null,
    overview: searchDescription(raw.Overview, 2000),
    imageTag: typeof raw.ImageTags?.Primary === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(raw.ImageTags.Primary) ? raw.ImageTags.Primary : null
  };
}
function createJellyfinCatalog({ baseUrl = process.env.JELLYFIN_BASE_URL, apiKey = process.env.JELLYFIN_API_KEY,
  userId = process.env.JELLYFIN_USER_ID, fetchImpl = globalThis.fetch } = {}) {
  let base;
  try {
    base = new URL(baseUrl);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) base = null;
  } catch { base = null; }
  const token = typeof apiKey === 'string' ? apiKey.trim() : '';
  const validUser = !userId || isJellyfinId(userId);
  const enabled = Boolean(base && token && validUser && typeof fetchImpl === 'function');
  const configuredUser = userId && validUser ? jellyfinId(userId) : null;
  function url(path, params = {}) {
    if (!enabled) throw new Error('Jellyfin catalog is not configured');
    const result = new URL(base.toString());
    result.pathname = `${base.pathname.replace(/\/+$/, '')}/${path}`;
    for (const [name, value] of Object.entries(params)) if (value != null) result.searchParams.set(name, String(value));
    if (configuredUser) result.searchParams.set('UserId', configuredUser);
    return result;
  }
  async function request(path, params) {
    let failure = 'connection';
    let upstreamStatus;
    try {
      const response = await fetchImpl(url(path, params).toString(), {
        headers: { accept: 'application/json', Authorization: `MediaBrowser Token=${JSON.stringify(token)}` },
        redirect: 'error', signal: AbortSignal.timeout(8000)
      });
      upstreamStatus = response.status;
      if (!response.ok) { failure = [401, 403].includes(response.status) ? 'authentication' : 'http'; throw new Error('request'); }
      failure = 'invalid-response';
      // Bound response reads even if the server ignores Limit or omits Content-Length.
      if (Number(response.headers?.get('content-length')) > 4 * 1024 * 1024) throw new Error('size');
      let bytes = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) throw new Error('size');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (cause) {
      const error = new Error('Jellyfin catalog request failed');
      error.code = 'JELLYFIN_DEPENDENCY';
      error.reason = cause?.name === 'TimeoutError' || cause?.name === 'AbortError' ? 'timeout' : failure;
      if (Number.isInteger(upstreamStatus)) error.upstreamStatus = upstreamStatus;
      throw error;
    }
  }
  async function list(path, params, { complete = true, paginated = true, playlist = false } = {}) {
    const found = [];
    const seen = new Set();
    for (let start = 0; ; start = found.length) {
      const data = await request(path, { ...params, ...(paginated ? { StartIndex: start, Limit: PAGE_SIZE, EnableTotalRecordCount: true } : {}),
        Fields: 'Overview', EnableImages: true, ImageTypeLimit: 1, EnableImageTypes: 'Primary', EnableUserData: false });
      if (!Array.isArray(data?.Items)) throw new Error('Invalid Jellyfin catalog response');
      if (complete && Number(data.TotalRecordCount) > MAX_ITEMS) throw new Error('Jellyfin collection exceeds 1000 items');
      for (const raw of data.Items) {
        const item = catalogItem(raw);
        const key = playlist ? raw.PlaylistItemId || item.id : item.id;
        if (seen.has(key)) throw new Error('Incomplete Jellyfin catalog response');
        seen.add(key); found.push(item);
        if (found.length > MAX_ITEMS) throw new Error('Jellyfin collection exceeds 1000 items');
      }
      if (!paginated && Number(data.TotalRecordCount) > found.length) throw new Error('Incomplete Jellyfin catalog response');
      if (!complete || !paginated) return found;
      if (Number.isInteger(data.TotalRecordCount) && found.length >= data.TotalRecordCount) return found;
      if (data.Items.length === 0) {
        if (Number(data.TotalRecordCount) > found.length) throw new Error('Incomplete Jellyfin catalog response');
        return found;
      }
      if (data.TotalRecordCount == null && data.Items.length < PAGE_SIZE) return found;
    }
  }
  async function item(id) {
    const expected = jellyfinId(id);
    // The single-item endpoint requires a user context on Jellyfin 12.
    // The collection endpoint supports API keys with an optional UserId.
    const data = await request('Items', { Ids: expected, Recursive: true, Limit: 1,
      Fields: 'Overview', EnableImages: true, ImageTypeLimit: 1, EnableImageTypes: 'Primary', EnableUserData: false });
    if (Array.isArray(data?.Items) && data.Items.length === 0) {
      const error = new Error('Jellyfin item not found');
      error.code = 'JELLYFIN_ITEM_NOT_FOUND';
      throw error;
    }
    if (!Array.isArray(data?.Items) || data.Items.length !== 1) throw new Error('Invalid Jellyfin catalog response');
    const result = catalogItem(data.Items[0]);
    if (result.id !== expected) throw new Error('Invalid Jellyfin catalog response');
    return result;
  }
  const byNumber = (a, b) => (a.seasonNumber ?? Infinity) - (b.seasonNumber ?? Infinity) ||
    (a.episodeNumber ?? Infinity) - (b.episodeNumber ?? Infinity) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
  return {
    enabled,
    async search(query, { titlesOnly = false, type = 'all' } = {}) {
      const text = String(query || '').trim().slice(0, 200);
      if (!text) return [];
      const types = type === 'playlist' ? ['Playlist'] : titlesOnly ? ['Movie', 'Series'] : ['Movie', 'Series', 'Episode'];
      if (type === 'all') types.push('Playlist');
      return list('Items', { SearchTerm: text, IsMissing: false, IncludeItemTypes: types.join(','), Recursive: true, SortBy: 'SortName', SortOrder: 'Ascending' }, { complete: false });
    },
    async playlistItems(id) {
      return list(`Playlists/${jellyfinId(id)}/Items`, {}, { playlist: true });
    },
    async seasons(seriesId) {
      const entries = await list(`Shows/${jellyfinId(seriesId)}/Seasons`, {}, { paginated: false });
      if (entries.some(entry => entry.type !== 'Season')) throw new Error('Invalid Jellyfin catalog response');
      return entries.sort(byNumber);
    },
    async episodes(seasonId, knownSeason) {
      const expected = jellyfinId(seasonId);
      const season = knownSeason || await item(expected);
      if (season.id !== expected || !isJellyfinId(season.seriesId)) throw new Error('Invalid Jellyfin catalog response');
      if (season.type !== 'Season' || !season.seriesId) throw new Error('Jellyfin item is not a season');
      const entries = await list(`Shows/${season.seriesId}/Episodes`, { SeasonId: season.id, IsMissing: false, SortBy: 'SortName' });
      if (entries.some(entry => entry.type !== 'Episode' || (entry.seasonId && entry.seasonId !== season.id))) {
        throw new Error('Invalid Jellyfin catalog response');
      }
      return entries.sort(byNumber);
    },
    item,
    async artwork(id, tag) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(tag)) throw new Error('Invalid image tag');
      const response = await fetchImpl(url(`Items/${jellyfinId(id)}/Images/Primary`, { tag, maxWidth: 480, quality: 85 }).toString(), {
        headers: { Authorization: `MediaBrowser Token=${JSON.stringify(token)}` }, redirect: 'error', signal: AbortSignal.timeout(8000)
      });
      const type = response.headers.get('content-type')?.split(';')[0].trim();
      if (!response.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type) || Number(response.headers.get('content-length')) > 2 * 1024 * 1024) throw new Error('Artwork unavailable');
      let size = 0; const chunks = [];
      for await (const chunk of response.body) { size += chunk.length; if (size > 2 * 1024 * 1024) throw new Error('Artwork too large'); chunks.push(chunk); }
      const bytes = Buffer.concat(chunks);
      const valid = type === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 : type === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
      if (!valid) throw new Error('Invalid artwork');
      return { bytes, type };
    },
    downloadUrl(id) {
      const result = url(`Items/${jellyfinId(id)}/Download`);
      result.searchParams.delete('UserId');
      result.searchParams.set('ApiKey', token);
      return result.toString();
    }
  };
}
module.exports = { createJellyfinCatalog, jellyfinId, isJellyfinId, MAX_ITEMS };
