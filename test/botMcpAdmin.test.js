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

function roleMoveFixture() {
  const f = fixture();
  const { createControlTool } = require('../src/botMcpControl');
  const roles = new Map();
  const addRole = (number, name, position, extra = {}) => {
    const id = number === 0 ? f.guildId : String(200000000000000000n + BigInt(number));
    const role = { id, guild: f.guild, name, rawPosition: position, color: 0, hoist: false, mentionable: false,
      managed: false, permissions: new PermissionsBitField(), get position() { return this.rawPosition; },
      comparePositionTo(other) { return this.rawPosition - other.rawPosition || Number(BigInt(other.id) - BigInt(this.id)); }, ...extra };
    roles.set(id, role);
    return role;
  };
  const everyone = addRole(0, '@everyone', 0);
  const unc = addRole(1, 'Unc', 1, { color: 0x1abc9c, hoist: true });
  const bots = addRole(2, 'Stream bots', 2, { managed: true });
  const other = addRole(3, 'Other role', 3);
  const primary = addRole(4, 'Primary bot', 4, { managed: true });
  const admins = addRole(5, 'Admins', 5, { permissions: new PermissionsBitField([P.Administrator]) });
  f.actor.roles.highest = admins;
  f.bot.roles.highest = primary;
  f.member.roles.highest = everyone;
  const mambo = { ...f.member, id: '300000000000000001', displayName: 'Mambo', nickname: 'Mambo', user: { username: 'mambo', bot: false }, voice: { channelId: null } };
  const match = { ...mambo, id: '300000000000000002', displayName: 'Mambo2', nickname: null, user: { username: 'mambo2', bot: true }, voice: { channelId: 'voice' } };
  const members = new Map([[mambo.id, mambo], [match.id, match]]);
  const assigned = new Map([...members.keys()].map(id => [id, new Set()]));
  for (const member of members.values()) member.roles = { highest: everyone, add: async role => assigned.get(member.id).add(role.id) };
  f.guild.members.fetch = async ({ user }) => user === f.actor.id ? f.actor : members.get(user);
  f.guild.members.search = async options => {
    f.calls.push(['search', options]);
    return new Map([...members].filter(([, m]) => [m.user.username, m.nickname].some(value => value?.toLowerCase().startsWith(options.query.toLowerCase()))).slice(0, options.limit));
  };
  let reads = 0;
  f.guild.roles.fetch = async id => { reads++; return id ? roles.get(id) : new Map(roles); };
  f.guild.roles.setPositions = async updates => {
    f.calls.push(['positions', updates]);
    for (const { role, position } of updates) roles.get(role).rawPosition = position;
  };
  const tool = createControlTool(createAdminTools({ getClient: () => f.client, userId: f.actor.id, guildId: f.guildId }));
  const run = (command, args) => tool.handler({ command, arguments: { guildId: f.guildId, ...args } });
  const order = () => [...roles.values()].sort((a, b) => a.comparePositionTo(b)).map(role => role.id);
  return { ...f, run, tool, roles, everyone, unc, bots, other, primary, admins, mambo, match, assigned, order, reads: () => reads };
}

test('search-members returns ambiguous matches including members outside voice, with only identity fields', async () => {
  const f = roleMoveFixture();
  const result = await f.run('search-members', { query: ' Mambo ' });
  assert.deepEqual(result.members, [
    { userId: f.mambo.id, username: 'mambo', displayName: 'Mambo', nickname: 'Mambo', bot: false },
    { userId: f.match.id, username: 'mambo2', displayName: 'Mambo2', nickname: null, bot: true }
  ]);
  assert.deepEqual(f.calls, [['search', { query: 'Mambo', limit: 20, cache: false }]]);
  assert.equal((await f.run('search-members', { query: 'Mambo', limit: 1 })).members.length, 1);
  assert.deepEqual(await f.run('search-members', { query: 'Missing' }), { members: [] });
  await assert.rejects(f.run('search-members', { query: ' ' }), /member name/);
  await assert.rejects(f.run('search-members', { query: 'Mambo', limit: 101 }), /Invalid arguments/);
});

test('move-role moves upward and downward next to an anchor and verifies read-back', async () => {
  const f = roleMoveFixture();
  const initial = f.order();
  const result = await f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.bots.id });
  assert.deepEqual(result, { roleId: f.unc.id, position: 2, anchorRoleId: f.bots.id, verified: true });
  assert.equal(f.reads(), 2);
  assert.deepEqual(f.order(), [f.everyone.id, f.bots.id, f.unc.id, f.other.id, f.primary.id, f.admins.id]);
  assert.deepEqual(f.calls[0][1], [{ role: f.bots.id, position: 1 }, { role: f.unc.id, position: 2 }]);
  await f.run('move-role', { roleId: f.unc.id, belowRoleId: f.bots.id });
  assert.deepEqual(f.order(), initial);
  const count = f.calls.length;
  await f.run('move-role', { roleId: f.unc.id, belowRoleId: f.bots.id });
  assert.equal(f.calls.length, count);
});

test('move-role rejects missing or duplicate anchors, unknown and managed roles, and hierarchy violations', async () => {
  const f = roleMoveFixture();
  for (const args of [{ roleId: f.unc.id }, { roleId: f.unc.id, aboveRoleId: f.bots.id, belowRoleId: f.other.id }]) {
    await assert.rejects(f.run('move-role', args), /Invalid arguments/);
  }
  for (const args of [
    { roleId: f.unc.id, aboveRoleId: f.primary.id },
    { roleId: f.unc.id, belowRoleId: f.admins.id },
    { roleId: f.unc.id, belowRoleId: f.everyone.id },
    { roleId: f.unc.id, aboveRoleId: f.everyone.id },
    { roleId: f.admins.id, aboveRoleId: f.unc.id },
    { roleId: f.bots.id, aboveRoleId: f.unc.id },
    { roleId: f.everyone.id, aboveRoleId: f.unc.id }
  ]) await assert.rejects(f.run('move-role', args), /highest roles|@everyone/);
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.unc.id }), /different/);
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: '999999999999999999' }), /selected server/);
  f.other.guild = { id: '999999999999999999' };
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.other.id }), /selected server/);
  f.other.guild = f.guild;
  f.actor.roles.highest = f.bots;
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.bots.id }), /highest roles/);
  f.actor.roles.highest = f.admins;
  f.bot.permissions = new PermissionsBitField();
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.bots.id }), /required Discord permissions/);
  assert.deepEqual(f.calls, []);
});

test('move-role reports failure when Discord does not confirm the new order', async () => {
  const f = roleMoveFixture();
  f.guild.roles.setPositions = async () => {};
  await assert.rejects(f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.bots.id }), /did not confirm/);
  assert.equal(f.reads(), 2);
});

test('isolated test-server fixture: reuse teal Unc, position it above streaming bots and assign only to Mambo', async () => {
  const f = roleMoveFixture();
  const { members } = await f.run('search-members', { query: 'Mambo' });
  const selected = members.find(m => m.username === 'mambo' && !m.bot);
  const { roles } = await f.run('list-roles');
  const unc = roles.find(role => role.name === 'Unc' && role.color === 0x1abc9c);
  assert.equal(unc.hoist, true);
  assert.deepEqual(unc.permissions, []);
  const move = await f.run('move-role', { roleId: unc.id, aboveRoleId: f.bots.id });
  assert.equal(move.verified, true);
  await f.run('assign-role', { userId: selected.userId, roleId: unc.id });
  assert.deepEqual([...f.assigned.get(f.mambo.id)], [unc.id]);
  assert.equal(f.assigned.get(f.match.id).size, 0);
  const refreshed = (await f.run('list-roles')).roles;
  assert.ok(refreshed.find(r => r.id === unc.id).position > refreshed.find(r => r.id === f.bots.id).position);
  assert.ok(refreshed.find(r => r.id === unc.id).position < refreshed.find(r => r.id === f.admins.id).position);
  assert.equal(refreshed.find(r => r.id === unc.id).hoist, true);
  assert.deepEqual(refreshed.find(r => r.id === unc.id).permissions, []);
  assert.equal(f.roles.size, roles.length);
});

test('move-role preserves the order of tied or sparse raw positions', async () => {
  const f = roleMoveFixture();
  f.bots.rawPosition = 3;
  f.other.rawPosition = 3;
  f.primary.rawPosition = 9;
  f.admins.rawPosition = 10;
  const before = f.order().filter(id => id !== f.unc.id);
  const result = await f.run('move-role', { roleId: f.unc.id, aboveRoleId: f.other.id });
  assert.equal(result.verified, true);
  assert.deepEqual(f.order().filter(id => id !== f.unc.id), before);
  assert.equal(f.order()[f.order().indexOf(f.other.id) + 1], f.unc.id);
  assert.ok(f.calls[0][1].every(update => update.position < f.primary.rawPosition));
});

function moderation() {
  const f = fixture();
  f.member.id = '123456789012345679';
  f.actor.permissions.add(P.ManageNicknames, P.MoveMembers);
  f.member.setNickname = async nickname => { f.calls.push(nickname); return { nickname }; };
  f.member.voice = { channel: f.channel, channelId: f.channel.id, disconnect: async () => f.calls.push('disconnect') };
  const tool = require('../src/botMcpControl').createControlTool(createAdminTools({
    getClient: () => f.client, userId: f.actor.id, guildId: f.guildId
  }));
  f.command = (command, args) => tool.handler({ command, arguments: { userId: f.member.id, ...args } });
  return f;
}

test('member nickname requires permission, rank and explicit valid nickname including reset', async () => {
  const f = moderation();
  const rename = nickname => f.command('set-member-nickname', { nickname });
  assert.equal((await rename(' Mambo ')).nickname, 'Mambo');
  f.member.nickname = 'Mambo';
  assert.equal((await rename('')).nickname, null);
  await assert.rejects(rename('x'.repeat(33)), /Invalid arguments/);
  await assert.rejects(rename('  '), /name/);
  f.member.roles.highest.position = 8;
  await assert.rejects(rename('Test'), /below/);
  f.bot.permissions = new PermissionsBitField();
  await assert.rejects(rename('Test'), /permissions/);
  assert.deepEqual(f.calls, ['Mambo', null]);
});

test('disconnect is scoped to server, channel, connected member and both permissions', async () => {
  const f = moderation();
  const disconnect = args => f.command('disconnect-member', args);
  await assert.rejects(disconnect({ guildId: '555555555555555555' }), /configured servers/);
  await assert.rejects(disconnect({ sourceChannelId: '666666666666666666' }), /expected voice/);
  f.actor.permissions = new PermissionsBitField([P.ViewChannel]);
  await assert.rejects(disconnect(), /permissions/);
  f.actor.permissions.add(P.MoveMembers);
  assert.equal((await disconnect()).disconnected, true);
  f.member.voice.channelId = null;
  assert.equal((await disconnect()).noOp, true);
  assert.deepEqual(f.calls, ['disconnect']);
});

test('primary bot sends rich embeds without pings, validates limits and Embed Links', async () => {
  const f = moderation();
  const tool = require('../src/botMcpControl').createControlTool(createAdminTools({
    getClient: () => f.client, userId: f.actor.id, guildId: f.guildId
  }));
  const send = (embeds, content) => tool.handler({ command: 'send-message', arguments: {
    channelId: f.guildId, embeds, ...(content ? { content } : {})
  } });
  const image = { url: 'https://example.com/img.jpg' };
  const rich = { title: 'Game night', description: 'Details', url: image.url, image, thumbnail: image,
    author: { name: 'Host', icon_url: image.url }, footer: { text: 'See you there' },
    timestamp: new Date().toISOString(), color: 123, fields: [{ name: 'Time', value: '8 PM', inline: true }] };
  await assert.rejects(send([rich]), /permissions/);
  f.actor.permissions.add(P.EmbedLinks);
  await send([rich]);
  await send([rich], '@everyone');
  assert.deepEqual(f.calls[0][1], { embeds: [rich], allowedMentions: { parse: [], repliedUser: false } });
  assert.equal(f.calls[1][1].content, '@everyone');
  for (const embeds of [[], [{}], [{ image: { url: 'file:///etc/passwd' } }], [{ title: 'a', timestamp: 'bad' }],
    [{ description: 'a'.repeat(4000) }, { description: 'b'.repeat(3000) }]]) await assert.rejects(send(embeds));
  assert.equal(f.calls.length, 2);
});
