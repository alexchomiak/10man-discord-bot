'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createVoiceTools } = require('../src/botMcpVoice');

test('split is scoped to the operator server and moves people only after both parties exist', async () => {
  const guildId = '123456789012345678';
  const moves = [];
  const source = { id: 'source', permissionsFor: () => ({ has: () => true }), members: new Map() };
  for (const id of ['operator', 'a', 'b', 'c', 'd', 'music-bot']) {
    source.members.set(id, { id, user: { bot: id === 'music-bot' }, voice: {
      channel: source, channelId: source.id, async setChannel(target) { moves.push([id, target.name]); }
    } });
  }
  const actor = source.members.get('operator');
  const guild = { available: true, members: { me: {}, fetch: async () => actor }, channels: { fetch: async () => new Map() } };
  let failSecond = true;
  const partyManager = {
    db: { prepare: () => ({ get: () => null }) }, config: {},
    serialize: fn => fn(), lobby: async () => ({}), occupiedNames: () => new Set(), displayName: name => name,
    async create(owner, privateParty, invitee, name, options) {
      assert.equal(moves.length, 0);
      assert.equal(owner, actor);
      assert.equal(options.managedSplit, true);
      if (name === 'B' && failSecond) throw new Error('Discord failed');
      return { id: name, name };
    }
  };
  const tools = createVoiceTools({ getClient: () => ({ isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } }),
    partyManager, userId: actor.id, guildIds: [guildId] });
  const split = tools.find(tool => tool.name === 'party-split').handler;
  await assert.rejects(split({ guildId: 'other', names: ['A', 'B'] }), /not enabled/);
  await assert.rejects(split({ names: ['A', 'a'] }), /different/);
  const failed = await split({ names: ['A', 'B'] });
  assert.equal(failed.parties.length, 1);
  assert.deepEqual(moves, []);
  failSecond = false;
  const result = await split({ names: ['A', 'B'] });
  assert.equal(result.parties.length, 2);
  assert.deepEqual(moves, [['operator', 'A'], ['a', 'B'], ['b', 'A'], ['c', 'B'], ['d', 'A']]);
});
