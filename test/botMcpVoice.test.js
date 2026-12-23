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
    db: {}, config: {},
    serialize: fn => fn(), lobby: async () => ({}), occupiedNames: () => new Set(), displayName: name => name,
    async create(owner, privateParty, invitee, name, options) {
      assert.equal(moves.length, 0);
      assert.equal(owner, actor);
      assert.equal(options.moveCreator, false);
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

test('MCP party creation leaves the operator in voice unless explicitly requested', async () => {
  const guildId = '123456789012345678';
  const actor = { id: 'operator' };
  const guild = { available: true, members: { me: {}, fetch: async () => actor } };
  const calls = [];
  const partyManager = {
    config: {}, db: {}, serialize: fn => fn(),
    create: async (...args) => {
      calls.push(args);
      return { id: String(calls.length), name: args[3] };
    }
  };
  const tools = createVoiceTools({
    getClient: () => ({ isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } }),
    partyManager, userId: actor.id, guildIds: [guildId]
  });
  const create = tools.find(tool => tool.name === 'bot-command').handler;
  await create({ name: 'First' });
  await create({ name: 'Second', private: true });
  await create({ name: 'Third', moveCreator: true });
  assert.deepEqual(calls, [
    [actor, false, null, 'First', { moveCreator: false }],
    [actor, true, null, 'Second', { moveCreator: false }],
    [actor, false, null, 'Third', { moveCreator: true }]
  ]);
});

test('leave is opt-in and disconnects only the configured Dot account', async () => {
  const { createControlTool } = require('../src/botMcpControl');
  const dotId = '123456789012345678';
  let moves = 0, allowed = false;
  const voice = { channelId: 'voice', channel: { permissionsFor: () => ({ has: () => allowed }) },
    disconnect: async () => { moves++; voice.channelId = null; } };
  const members = new Map([['owner', { id: 'owner' }], [dotId, { id: dotId, voice }]]);
  const guild = { available: true, members: { me: { id: 'main' }, fetch: async id => members.get(id) } };
  const control = id => createControlTool(createVoiceTools({ userId: 'owner', dotId: id, guildIds: ['home'],
    getClient: () => ({ isReady: () => true, guilds: { cache: new Map([['home', guild]]) } }) }));
  const command = { command: 'leave' };
  await assert.rejects(control().handler(command), /Unknown/);
  const tool = control(dotId);
  for (const args of [{ workerId: 'one' }, { userId: 'other' }, { guildId: 'other' }]) {
    await assert.rejects(tool.handler({ ...command, arguments: args }), /Invalid arguments/);
  }
  await assert.rejects(tool.handler(command), /Move Members/);
  allowed = true;
  assert.deepEqual(await tool.handler(command), { ok: true });
  assert.deepEqual(await tool.handler(command), { ok: true, noOp: true });
  assert.equal(moves, 1);
});
