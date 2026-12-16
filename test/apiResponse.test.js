'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('API responses preserve JSON errors and describe HTML gateway failures safely', async () => {
  const { readApiResponse } = await import('../web/src/apiResponse.mjs');
  await assert.rejects(readApiResponse(new Response('<html>private upstream detail</html>', { status: 502 })), error => error.status === 502 && /gateway/.test(error.message) && !/private|JSON/.test(error.message));
  await assert.rejects(readApiResponse(new Response(JSON.stringify({ error: 'Jellyfin unavailable' }), { status: 502 })), /Jellyfin unavailable/);
  assert.deepEqual(await readApiResponse(new Response('{"items":[]}')), { items: [] });
});
