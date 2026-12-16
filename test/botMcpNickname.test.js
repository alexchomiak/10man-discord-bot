'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { PermissionFlagsBits: P } = require('discord.js');
const { createNicknameTool } = require('../src/botMcpNickname');

function fixture() {
  const changes = [];
  function member(id, position, permissions) {
    return { id, position, permissions: { has: flag => permissions.includes(flag) }, roles: {
      highest: { comparePositionTo: role => position - role.position, position }
    }, setNickname: async (...args) => changes.push([id, ...args]) };
  }
  const actor = member('actor', 30, [P.ManageNicknames]);
  const bot = member('primary', 20, [P.ChangeNickname, P.ManageNicknames]);
  const worker = member('worker-user', 10, []);
  const members = new Map([actor, bot, worker].map(value => [value.id, value]));
  const fetched = [];
  const guild = { available: true, ownerId: 'owner', members: {
    fetch: async options => { fetched.push(options); return members.get(options.user); },
    fetchMe: async options => { assert.equal(options.force, true); return bot; }
  } };
  const client = { user: { id: bot.id }, isReady: () => true, guilds: { cache: new Map([['home', guild], ['extra', guild]]) } };
  const broker = { getWorker: id => id === 'stream' ? { userId: worker.id } : null };
  const tool = createNicknameTool({ getClient: () => client, broker, userId: actor.id, guildId: 'home', guildIds: ['home', 'extra'] });
  return { tool, actor, bot, worker, guild, client, changes, fetched };
}

test('nickname targets primary by default and uses selected worker identity in scoped servers', async () => {
  const f = fixture();
  assert.deepEqual(await f.tool.handler({ nickname: 'Primary' }), { guildId: 'home', userId: 'primary', nickname: 'Primary' });
  await f.tool.handler({ workerId: 'stream', guildId: 'extra', nickname: '' });
  assert.deepEqual(f.changes, [['primary', 'Primary', 'MCP bot nickname administration'], ['worker-user', null, 'MCP bot nickname administration']]);
  assert.ok(f.fetched.every(options => options.force === true));
});

test('rejects missing/oversized nicknames, unavailable workers and out of scope servers without mutations', async () => {
  const f = fixture();
  for (const args of [{}, { nickname: 'a'.repeat(33) }, { nickname: 'x', guildId: 'elsewhere' }, { nickname: 'x', workerId: 'unknown' }, { nickname: 'x', workerId: '' }]) {
    await assert.rejects(f.tool.handler(args));
  }
  f.client.isReady = () => false;
  await assert.rejects(f.tool.handler({ nickname: 'x' }), /reconnecting/);
  assert.deepEqual(f.changes, []);
});

test('requires configured actor Manage Nicknames and actor role hierarchy', async () => {
  const f = fixture();
  f.actor.permissions.has = () => false;
  await assert.rejects(f.tool.handler({ nickname: 'x' }), /You need Manage/);
  f.actor.permissions.has = () => true;
  f.actor.roles.highest.comparePositionTo = () => 0;
  await assert.rejects(f.tool.handler({ nickname: 'x', workerId: 'stream' }), /Your highest role/);
  f.guild.ownerId = f.actor.id;
  await f.tool.handler({ nickname: 'owner authorized', workerId: 'stream' });
  assert.equal(f.changes.length, 1);
});

test('self changes require Change Nickname; worker changes require primary Manage Nicknames and hierarchy', async () => {
  const f = fixture();
  f.bot.permissions.has = flag => flag === P.ManageNicknames;
  await assert.rejects(f.tool.handler({ nickname: 'x' }), /Change Nickname/);
  f.bot.permissions.has = flag => flag === P.ChangeNickname;
  await assert.rejects(f.tool.handler({ nickname: 'x', workerId: 'stream' }), /primary bot needs Manage/);
  await f.tool.handler({ nickname: 'self' });
  f.bot.permissions.has = () => true;
  f.bot.roles.highest.comparePositionTo = () => 0;
  await assert.rejects(f.tool.handler({ nickname: 'x', workerId: 'stream' }), /primary bot’s highest role/);
  f.guild.ownerId = f.worker.id;
  await assert.rejects(f.tool.handler({ nickname: 'x', workerId: 'stream' }), /Your highest role/);
  assert.equal(f.changes.length, 1);
});

test('Discord nickname rejection propagates without reporting success', async () => {
  const f = fixture();
  f.worker.setNickname = async () => { throw new Error('Discord denied'); };
  await assert.rejects(f.tool.handler({ nickname: 'x', workerId: 'stream' }), /Discord denied/);
});
