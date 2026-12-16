'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { createAdminTools } = require('../src/botMcpAdmin');

function fixture() {
  const guildId = '123456789012345678';
  const calls = [];
  const highest = position => ({ position, comparePositionTo(other) { return this.position - other.position; } });
  const actor = { id: 'actor', roles: { highest: highest(8) }, permissions: new PermissionsBitField([P.ManageRoles, P.ManageChannels, P.ViewChannel, P.SendMessages]) };
  const bot = { id: 'bot', roles: { highest: highest(10) }, permissions: actor.permissions };
  const member = { id: 'member', roles: { highest: highest(1), add: async role => calls.push(['assign', role.id]), remove: async role => calls.push(['remove', role.id]) } };
  const role = { ...highest(2), id: 'role', name: 'Role', permissions: new PermissionsBitField(), managed: false, edit: async options => { calls.push(['edit-role', options]); return role; }, delete: async () => calls.push(['delete-role']) };
  const guild = { id: guildId, available: true, ownerId: 'owner', members: { fetch: async ({ user }) => user === 'actor' ? actor : member, fetchMe: async () => bot } };
  const channel = { id: 'channel', guild, name: 'Channel', type: ChannelType.GuildText, permissionsFor: principal => principal.permissions, send: async options => { calls.push(['send', options]); return { id: 'message' }; }, edit: async options => { calls.push(['edit-channel', options]); return channel; }, delete: async () => calls.push(['delete-channel']) };
  const category = { ...channel, id: 'category', type: ChannelType.GuildCategory };
  guild.roles = { fetch: async roleId => roleId ? role : new Map([[role.id, role]]), create: async options => { calls.push(['create-role', options]); return role; } };
  guild.channels = { fetch: async channelId => channelId ? channelId === 'category' ? category : channel : new Map([[channel.id, channel]]), create: async options => { calls.push(['create-channel', options]); return channel; } };
  const client = { isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } };
  const tools = createAdminTools({ getClient: () => client, userId: actor.id, guildId });
  const run = (name, args = {}) => tools.find(tool => tool.name === name).handler(args);
  return { guildId, actor, bot, role, member, channel, category, guild, client, calls, run };
}

test('admin rejects other guilds and checks both principals before writes', async () => {
  const f = fixture();
  await assert.rejects(f.run('create-role', { guildId: 'other', name: 'Test' }), /configured servers/);
  f.bot.permissions = new PermissionsBitField();
  await assert.rejects(f.run('create-role', { name: 'Test' }), /required Discord permissions/);
  assert.deepEqual(f.calls, []);
});

test('roles default to no permissions and reject escalation and hierarchy bypass', async () => {
  const f = fixture();
  await f.run('create-role', { name: 'Test' });
  assert.deepEqual(f.calls[0][1].permissions, []);
  await assert.rejects(f.run('create-role', { name: 'Admin', permissions: ['Administrator'] }), /held by both/);
  await assert.rejects(f.run('create-role', { name: 'Kick', permissions: ['KickMembers'] }), /held by both/);
  f.role.permissions = new PermissionsBitField([P.Administrator]);
  await assert.rejects(f.run('assign-role', { roleId: 'role', userId: 'member' }), /every permission/);
  f.role.permissions = new PermissionsBitField();
  f.role.position = 8;
  await assert.rejects(f.run('delete-role', { roleId: 'role' }), /highest roles/);
  f.role.position = 2;
  f.role.managed = true;
  await assert.rejects(f.run('edit-role', { roleId: 'role', name: 'Managed' }), /unmanaged/);
});

test('member assignments require target hierarchy and use explicit roles', async () => {
  const f = fixture();
  await f.run('assign-role', { roleId: 'role', userId: 'member' });
  await f.run('remove-role', { roleId: 'role', userId: 'member' });
  assert.deepEqual(f.calls, [['assign', 'role'], ['remove', 'role']]);
  f.member.roles.highest.position = 8;
  await assert.rejects(f.run('assign-role', { roleId: 'role', userId: 'member' }), /Member must be below/);
});

test('channels respect category access, channel permissions and type-specific fields', async () => {
  const f = fixture();
  await f.run('create-channel', { name: 'Chat', type: 'text', parentId: 'category', topic: 'Topic' });
  assert.equal(f.calls[0][1].parent, 'category');
  assert.equal(f.calls[0][1].type, ChannelType.GuildText);
  await f.run('edit-channel', { channelId: 'channel', parentId: 'category' });
  assert.equal(f.calls[1][1].lockPermissions, false);
  await assert.rejects(f.run('create-channel', { name: 'Chat', type: 'category', parentId: 'category' }), /cannot have parents/);
  await assert.rejects(f.run('edit-channel', { channelId: 'channel', userLimit: 5 }), /unsupported/);
  f.channel.permissionsFor = () => new PermissionsBitField([P.ViewChannel]);
  await assert.rejects(f.run('delete-channel', { channelId: 'channel' }), /required Discord permissions/);
});

test('messages check channel permissions for both principals and suppress pings', async () => {
  const f = fixture();
  await f.run('send-message', { channelId: 'channel', content: '@everyone hello' });
  assert.deepEqual(f.calls[0], ['send', { content: '@everyone hello', allowedMentions: { parse: [], repliedUser: false } }]);
  f.bot.permissions = new PermissionsBitField([P.ViewChannel]);
  await assert.rejects(f.run('send-message', { channelId: 'channel', content: 'blocked' }), /required Discord permissions/);
  assert.equal(f.calls.length, 1);
});

test('optional server allowlist is explicit and channels cannot escape selected server', async () => {
  const f = fixture();
  const other = '223456789012345678';
  f.client.guilds.cache.set(other, f.guild);
  const tools = createAdminTools({ getClient: () => f.client, userId: 'actor', guildId: f.guildId, guildIds: [f.guildId, other] });
  const result = await tools.find(tool => tool.name === 'list-roles').handler({ guildId: other });
  assert.equal(result.roles[0].id, 'role');
  f.channel.guild = { id: 'elsewhere' };
  await assert.rejects(f.run('send-message', { channelId: 'channel', content: 'blocked' }), /selected server/);
});

test('named Administrator grants require both effective administrators; existing role edits are bounded', async () => {
  const f = fixture();
  f.actor.permissions = new PermissionsBitField([P.Administrator]);
  await assert.rejects(f.run('create-role', { name: 'Admin', permissions: ['Administrator'] }), /held by both/);
  f.bot.permissions = new PermissionsBitField([P.Administrator]);
  await f.run('create-role', { name: 'Admin', permissions: ['Administrator'] });
  assert.equal(f.calls[0][1].permissions.has(P.Administrator), true);
  f.bot.permissions = new PermissionsBitField([P.ManageRoles]);
  f.role.permissions = new PermissionsBitField([P.Administrator]);
  await assert.rejects(f.run('edit-role', { roleId: 'role', name: 'Edited' }), /existing role/);
});

test('role and channel edits and deletions use specific Discord operations', async () => {
  const f = fixture();
  await f.run('edit-role', { roleId: 'role', name: 'Renamed', permissions: ['ViewChannel'] });
  await f.run('delete-role', { roleId: 'role' });
  await f.run('edit-channel', { channelId: 'channel', topic: 'Updated' });
  await f.run('delete-channel', { channelId: 'channel' });
  assert.deepEqual(f.calls.map(call => call[0]), ['edit-role', 'delete-role', 'edit-channel', 'delete-channel']);
  await assert.rejects(f.run('edit-role', { roleId: 'role' }), /at least one/);
  await assert.rejects(f.run('edit-channel', { channelId: 'channel' }), /at least one/);
});
