'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createJellyfinCatalog, isJellyfinId } = require('../src/jellyfinCatalog');
const id = n => n.toString(16).padStart(32, '0');
const raw = (n, type = 'Episode', extra = {}) => ({ Id: id(n), Type: type, Name: `Title ${n}`, IndexNumber: n, ...extra });
function client(handler) {
  const calls = [];
  const catalog = createJellyfinCatalog({ baseUrl: 'https://jellyfin.example/prefix/', apiKey: 'SECRET', fetchImpl: async (url, options) => {
    calls.push({ url: new URL(url), options });
    return new Response(JSON.stringify(await handler(new URL(url), calls.length)));
  } });
  return { catalog, calls };
}
test('disabled configuration and strict IDs prevent arbitrary source URLs', async () => {
  assert.equal(createJellyfinCatalog({ baseUrl: '', apiKey: '' }).enabled, false);
  assert.equal(createJellyfinCatalog({ baseUrl: 'https://user:pass@example.com', apiKey: 'key' }).enabled, false);
  for (const invalid of ['../foo', 'http://evil', 'a-'.repeat(32), 123]) assert.equal(isJellyfinId(invalid), false);
  assert.equal(isJellyfinId('12345678-abcd-1234-abcd-123456789abc'), true);
  const { catalog, calls } = client(() => ({}));
  await assert.rejects(catalog.item('../foo'), /Invalid/);
  assert.throws(() => catalog.downloadUrl('../foo'), /Invalid/);
  assert.equal(calls.length, 0);
});
test('catalog authenticates with headers and projects safe metadata', async () => {
  const { catalog, calls } = client(() => ({ Items: [raw(1, 'Movie', { Path: '/private/movie', RunTimeTicks: 150000000, ProductionYear: 2020 })] }));
  const result = await catalog.search('movie');
  assert.equal(result[0].durationSec, 15);
  assert.equal(result[0].year, 2020);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal(JSON.stringify(result).includes('/private'), false);
  assert.equal(calls[0].url.pathname, '/prefix/Items');
  assert.equal(calls[0].url.searchParams.get('SearchTerm'), 'movie');
  assert.equal(calls[0].url.toString().includes('SECRET'), false);
  assert.equal(calls[0].options.headers.Authorization, 'MediaBrowser Token="SECRET"');
  assert.equal(calls[0].options.headers['X-Emby-Token'], undefined);
  assert.equal(new URL(catalog.downloadUrl(id(1))).searchParams.get('ApiKey'), 'SECRET');
  assert.equal(new URL(catalog.downloadUrl(id(1))).searchParams.has('api_key'), false);
  assert.equal(calls[0].options.redirect, 'error');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(new URL(catalog.downloadUrl(id(1))).pathname, `/prefix/Items/${id(1)}/Download`);
  await catalog.search('movie', { titlesOnly: true });
  assert.equal(calls[1].url.searchParams.get('IncludeItemTypes'), 'Movie,Series,Playlist');
  assert.equal(calls[1].url.searchParams.get('EnableImages'), 'true');
});
test('season episodes paginate to completion and sort episode numbers', async () => {
  const { catalog, calls } = client(url => {
    if (url.pathname.endsWith('/Items')) return { Items: [raw(99, 'Season', { SeriesId: id(98), IndexNumber: 2 })] };
    const start = Number(url.searchParams.get('StartIndex'));
    return { Items: start === 0 ? [raw(3), raw(1)] : [raw(2)], TotalRecordCount: 3 };
  });
  assert.deepEqual((await catalog.episodes(id(99))).map(x => x.episodeNumber), [1, 2, 3]);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url.pathname, `/prefix/Shows/${id(98)}/Episodes`);
  assert.equal(calls[2].url.searchParams.get('StartIndex'), '2');
  assert.equal(calls[1].url.searchParams.get('SeasonId'), id(99));
  assert.equal(calls[1].url.searchParams.get('IsMissing'), 'false');
  assert.equal(calls[1].url.searchParams.get('SortBy'), 'SortName');
});
test('oversized, incomplete and duplicate collections fail atomically', async () => {
  for (const response of [{ Items: [], TotalRecordCount: 1001 }, { Items: [], TotalRecordCount: 1 }, { Items: [raw(1, 'Season'), raw(1, 'Season')], TotalRecordCount: 2 }]) {
    const { catalog } = client(() => response);
    await assert.rejects(catalog.seasons(id(9)), /exceeds|Incomplete/);
  }
});
test('errors and mismatched item IDs never expose server messages or credentials', async () => {
  const catalog = createJellyfinCatalog({ baseUrl: 'https://example.com', apiKey: 'SECRET', fetchImpl: async () => { throw new Error('SECRET https://private'); } });
  await assert.rejects(catalog.item(id(1)), error => error.message === 'Jellyfin catalog request failed');
  const mismatch = client(() => ({ Items: [raw(2, 'Movie')] })).catalog;
  await assert.rejects(mismatch.item(id(1)), /Invalid Jellyfin catalog response/);
});
test('invalid optional user ID disables configuration without throwing', () => {
  const catalog = createJellyfinCatalog({ baseUrl: 'https://example.com', apiKey: 'SECRET', userId: '../bad' });
  assert.equal(catalog.enabled, false);
});
test('seasons endpoint returns a complete unpaginated list and search includes episodes', async () => {
  const { catalog, calls } = client(() => ({ Items: [raw(1, 'Season')], TotalRecordCount: 1 }));
  await catalog.seasons(id(99));
  assert.equal(calls[0].url.searchParams.has('StartIndex'), false);
  assert.equal(calls[0].url.searchParams.has('Limit'), false);
  await catalog.search('show');
  assert.equal(calls[1].url.searchParams.get('IncludeItemTypes'), 'Movie,Series,Episode,Playlist');
});
test('known season avoids a repeated item request and validates identity', async () => {
  const { catalog, calls } = client(() => ({ Items: [raw(1)], TotalRecordCount: 1 }));
  await catalog.episodes(id(99), { id: id(99), type: 'Season', seriesId: id(98) });
  assert.equal(calls.length, 1);
  await assert.rejects(catalog.episodes(id(99), { id: id(97), type: 'Season', seriesId: id(98) }), /Invalid/);
  assert.equal(calls.length, 1);
});
test('dependency diagnostics expose only safe reasons and status', async () => {
  for (const [status, reason] of [[401, 'authentication'], [503, 'http'], [200, 'invalid-response']]) {
    const catalog = createJellyfinCatalog({ baseUrl: 'https://example.com', apiKey: 'SECRET', fetchImpl: async () => new Response('private details SECRET', { status }) });
    await assert.rejects(catalog.search('movie'), error => error.code === 'JELLYFIN_DEPENDENCY' && error.reason === reason && error.upstreamStatus === status && !JSON.stringify(error).includes('SECRET'));
  }
});

test('item lookup uses API-key compatible collection endpoint and exact IDs', async () => {
  for (const type of ['Movie', 'Episode', 'Season']) {
    const { catalog, calls } = client(() => ({ Items: [raw(1, type, { SeriesId: id(98) })] }));
    const result = await catalog.item(id(1));
    assert.equal(result.type, type);
    assert.equal(result.seriesId, id(98));
    assert.equal(calls[0].url.pathname, '/prefix/Items');
    for (const [key, value] of Object.entries({ Ids: id(1), Recursive: 'true', Limit: '1', Fields: 'Overview', EnableUserData: 'false' })) {
      assert.equal(calls[0].url.searchParams.get(key), value);
    }
    assert.equal(calls[0].url.searchParams.has('UserId'), false);
  }
  for (const response of [{}, { Items: [raw(1), raw(2)] }, { Items: [raw(2)] }]) {
    await assert.rejects(client(() => response).catalog.item(id(1)), /Invalid Jellyfin catalog response/);
  }
  await assert.rejects(client(() => ({ Items: [] })).catalog.item(id(1)), error => error.code === 'JELLYFIN_ITEM_NOT_FOUND');
  let requested;
  const catalog = createJellyfinCatalog({ baseUrl: 'https://example.com', apiKey: 'SECRET', userId: id(9), fetchImpl: async url => {
    requested = new URL(url);
    return new Response(JSON.stringify({ Items: [raw(1)] }));
  } });
  await catalog.item(id(1));
  assert.equal(requested.searchParams.get('UserId'), id(9));
});

test('playlist browse preserves ordered repeats across pages and filters playlist-only search', async () => {
  const { catalog, calls } = client(url => {
    if (!url.pathname.includes('/Playlists/')) return { Items: [raw(9, 'Playlist')] };
    const ids = url.searchParams.get('StartIndex') === '0' ? [2, 1] : [2];
    return { Items: ids.map(n => raw(n, 'Movie', { PlaylistItemId: url.searchParams.get('StartIndex') + n })), TotalRecordCount: 3 };
  });
  await catalog.search('movie', { type: 'playlist' });
  assert.equal(calls[0].url.searchParams.get('IncludeItemTypes'), 'Playlist');
  assert.deepEqual((await catalog.playlistItems(id(9))).map(item => item.id), [id(2), id(1), id(2)]);
  assert.equal(calls[1].url.pathname, '/prefix/Playlists/' + id(9) + '/Items');
});
