'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PartyManager } = require('../src/partyManager');
test('party cleanup preserves occupied channels and retries role deletion before deleting its record', async () => {
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: 'lobby' });
  let occupied = true, channelExists = true, roleExists = true, failRole = true;
  const channel = { id: 'voice', type: 2, delete: async () => { channelExists = false; } };
  const role = { id: 'role', delete: async () => { if (failRole) throw new Error('Forbidden'); roleExists = false; } };
  const guild = { available: true, voiceStates: { cache: { values: () => occupied ? [{ channelId: 'voice' }] : [] } },
    channels: { fetch: async () => new Map(channelExists ? [['voice', channel]] : []) },
    roles: { fetch: async () => new Map(roleExists ? [['role', role]] : []) } };
  await manager.start({ isReady: () => true, guilds: { cache: new Map([['guild', guild]]) } });
  manager.db.prepare('INSERT INTO voice_parties (id,guild_id,owner_id,channel_id,role_id,private) VALUES (?,?,?,?,?,?)').run('test', 'guild', 'owner', 'voice', 'role', 1);
  await manager.cleanup();
  assert.equal(channelExists, true);
  occupied = false;
  await manager.cleanup();
  assert.equal(channelExists, false);
  assert.equal(manager.db.prepare('SELECT count(*) AS n FROM voice_parties').get().n, 1);
  failRole = false;
  await manager.cleanup();
  assert.equal(roleExists, false);
  assert.equal(manager.db.prepare('SELECT count(*) AS n FROM voice_parties').get().n, 0);
  await manager.close();
});

test('party default names rotate and newly created private parties retain joining grace', async () => {
  const { ChannelType, PermissionFlagsBits: P } = require('discord.js');
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '1' });
  const channels = new Map();
  const lobby = { id: '1', guildId: 'guild', parentId: null, type: ChannelType.GuildVoice, rawPosition: 9 };
  channels.set('1', lobby);
  channels.set('2', { id: '2', parentId: null, type: ChannelType.GuildVoice, rawPosition: 30 });
  let created, position, roleCount = 0;
  const guild = { id: 'guild', available: true, voiceStates: { cache: new Map() },
    roles: { fetch: async () => new Map(), create: async () => ({ id: 'role' + ++roleCount }) },
    members: { me: { id: 'bot' } },
    channels: { fetch: async id => id ? channels.get(id) : channels,
      create: async options => {
        created = options;
        const channel = { id: String(channels.size + 10), parentId: null, type: ChannelType.GuildVoice, rawPosition: 50,
          setPosition: async value => { position = value; }, setName: async value => { channel.name = value; } };
        channels.set(channel.id, channel);
        return channel;
      } } };
  await manager.start({ isReady: () => true, channels: { fetch: async () => lobby }, guilds: { cache: new Map([['guild', guild]]) } });
  try {
    const names = [];
    for (let i = 0; i < 5; i++) {
      const member = { id: 'owner' + i, guild, voice: { channelId: null }, roles: { add: async () => {} } };
      const channel = await manager.create(member, true, { roles: { add: async () => {} } });
      names.push(channel.name);
      assert.equal(position, 1);
      assert.deepEqual(created.permissionOverwrites[0].deny, [P.ViewChannel, P.Connect]);
    }
    assert.deepEqual(names, ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Alpha (2)']);
    await manager.cleanup();
    assert.equal(manager.db.prepare('SELECT count(*) AS n FROM voice_parties').get().n, 5, 'new private parties retain a full joining grace interval');
  } finally { await manager.close(); }
});

function partyFixture() {
  const { EventEmitter } = require('node:events');
  const channels = new Map();
  const roles = new Map();
  const members = new Map();
  const created = [];
  const lobby = { id: '100', guildId: 'guild', parentId: null, type: 2, rawPosition: 0 };
  channels.set(lobby.id, lobby);
  const guild = { id: 'guild', shardId: 0, available: true, voiceStates: { cache: new Map() },
    members: { me: { id: 'bot' }, fetch: async id => members.get(id) },
    roles: { fetch: async () => roles, create: async options => {
      const role = { id: String(200 + roles.size), ...options };
      roles.set(role.id, role); return role;
    } },
    channels: { fetch: async id => id ? channels.get(id) : channels, create: async options => {
      const channel = { id: String(300 + created.length), ...options, parentId: options.parent,
        rawPosition: 10, setPosition: async () => {}, setName: async name => { channel.name = name; } };
      channels.set(channel.id, channel); created.push(channel); return channel;
    } } };
  function member(id, channelId = null) {
    const value = { id, guild, user: { bot: false }, grants: [],
      roles: { add: async role => value.grants.push(typeof role === 'string' ? role : role.id) },
      voice: { channelId, setChannel: async channel => {
        value.voice.channelId = channel.id; value.voice.channel = channel;
      } } };
    members.set(id, value); return value;
  }
  const client = new EventEmitter();
  Object.assign(client, { isReady: () => true, guilds: { cache: new Map([['guild', guild]]) },
    channels: { fetch: async () => lobby } });
  return { client, guild, created, roles, member };
}

test('public lobby voice event creates a public party and moves its owner', async t => {
  const { PermissionFlagsBits: P } = require('discord.js');
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100' });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  const owner = fixture.member('owner', '100');
  await manager.handleVoiceStateUpdate({ channelId: null }, { channelId: '100', member: owner });
  assert.equal(fixture.created.length, 1);
  assert.equal(owner.voice.channelId, fixture.created[0].id);
  assert.equal(fixture.roles.size, 0);
  assert.deepEqual(fixture.created[0].permissionOverwrites[0].allow, [P.ViewChannel, P.Connect, P.Speak]);
  assert.equal(manager.db.prepare('SELECT private FROM voice_parties').get().private, 0);
});

test('one creator can open multiple parties without leaving their current channel', async t => {
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100' });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  const owner = fixture.member('owner', '500');
  await manager.create(owner, false, null, 'First', { moveCreator: false });
  await manager.create(owner, true, null, 'Second', { moveCreator: false });
  await assert.rejects(manager.create(owner, false, null, 'first', { moveCreator: false }), /already exists/);
  assert.equal(owner.voice.channelId, '500');
  assert.deepEqual(fixture.created.map(channel => channel.name), ['First', 'Second']);
  assert.equal(owner.grants.length, 1);
  assert.equal(manager.db.prepare('SELECT count(*) AS n FROM voice_parties WHERE owner_id = ? AND created_at > 0').get(owner.id).n, 2);
  owner.voice.channelId = '100';
  await manager.handleVoiceStateUpdate({ channelId: '500' }, { channelId: '100', member: owner });
  assert.equal(fixture.created.length, 3);
  assert.equal(owner.voice.channelId, fixture.created[2].id);
});

test('private invite from outside voice grants owner and invitee the private role', async t => {
  const { PermissionFlagsBits: P } = require('discord.js');
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100' });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  const owner = fixture.member('owner');
  const invitee = fixture.member('invitee');
  const result = await manager.handleCommand({ guild: fixture.guild, user: { id: owner.id },
    options: { getSubcommand: () => 'invite', getUser: () => ({ id: invitee.id, username: 'Guest', bot: false }) } });
  assert.match(result, /Private party created/);
  assert.equal(owner.voice.channelId, null);
  assert.equal(fixture.roles.size, 1);
  assert.deepEqual(owner.grants, invitee.grants);
  assert.equal(owner.grants.length, 1);
  const overwrites = fixture.created[0].permissionOverwrites;
  assert.deepEqual(overwrites[0].deny, [P.ViewChannel, P.Connect]);
  assert.deepEqual(overwrites.find(item => item.id === owner.grants[0]).allow, [P.ViewChannel, P.Connect, P.Speak]);
});

test('party name cursor survives closing and reopening the SQLite data file', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'party-cursor-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const fixture = partyFixture();
  const config = { sqlitePath: path.join(directory, 'bot.db'), partyLobbyChannelId: '100', partyNames: ['First', 'Second'] };
  let manager = new PartyManager(config);
  await manager.start(fixture.client);
  const first = await manager.create(fixture.member('owner1'), true, fixture.member('guest1'));
  assert.equal(first.name, 'First');
  await manager.close();
  manager = new PartyManager(config);
  t.after(() => manager.close());
  await manager.start(fixture.client);
  const second = await manager.create(fixture.member('owner2'), true, fixture.member('guest2'));
  assert.equal(second.name, 'Second');
});

test('cleanup skips a disconnected shard even when SDK readiness remains true', async t => {
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100' });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  let deleted = false;
  fixture.created.push({ id: 'voice' });
  fixture.guild.channels.fetch = async () => new Map([['voice', { id: 'voice', type: 2, delete: async () => { deleted = true; } }]]);
  manager.db.prepare('INSERT INTO voice_parties (id,guild_id,owner_id,channel_id,private) VALUES (?,?,?,?,?)').run('stale', 'guild', 'owner', 'voice', 0);
  fixture.client.emit('shardDisconnect', {}, 0);
  await manager.cleanup();
  assert.equal(deleted, false);
  fixture.client.emit('shardResume', 0);
  await manager.cleanup();
  assert.equal(deleted, true);
});


test('named create defaults public, supports private and leaves the default cursor untouched', async t => {
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100' });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  for (const [id, privacy] of [['public-owner', null], ['private-owner', 'true']]) {
    const owner = fixture.member(id);
    const message = await manager.handleCommand({ guild: fixture.guild, user: { id },
      options: { getSubcommand: () => 'create', getString: key => key === 'name' ? `Movie Night ${id}` : privacy } });
    assert.match(message, /Party created/);
    assert.equal(fixture.created.at(-1).name, `Movie Night ${id}`);
    assert.equal(owner.grants.length, privacy ? 1 : 0);
  }
  assert.equal(manager.db.prepare('SELECT count(*) AS n FROM voice_party_names').get().n, 0);
  const owner = fixture.member('lobby-owner', '100');
  await manager.handleVoiceStateUpdate({ channelId: null }, { channelId: '100', member: owner });
  assert.equal(fixture.created.at(-1).name, 'Alpha');
});


test('party display names preserve a literal prefix and truncate without splitting emoji', () => {
  const manager = new PartyManager({ partyNamePrefix: 'Party - ' });
  assert.equal(manager.displayName('Alpha'), 'Party - Alpha');
  assert.equal(new PartyManager({}).displayName('Alpha'), 'Alpha');
  manager.config.partyNamePrefix = 'x'.repeat(99);
  assert.equal(manager.displayName('😀'), 'x'.repeat(99));
});


test('creation skips occupied default names and rejects explicit and renamed duplicates', async t => {
  const fixture = partyFixture();
  const manager = new PartyManager({ sqlitePath: ':memory:', partyLobbyChannelId: '100', partyNames: ['Alpha', 'Bravo'] });
  await manager.start(fixture.client);
  t.after(() => manager.close());
  const first = fixture.member('first', '100');
  await manager.handleVoiceStateUpdate({ channelId: null }, { channelId: '100', member: first });
  assert.equal(fixture.created[0].name, 'Alpha');
  const second = fixture.member('second', '100');
  await manager.handleVoiceStateUpdate({ channelId: null }, { channelId: '100', member: second });
  assert.equal(fixture.created[1].name, 'Bravo');
  const third = fixture.member('third', '100');
  await manager.handleVoiceStateUpdate({ channelId: null }, { channelId: '100', member: third });
  assert.equal(fixture.created[2].name, 'Alpha (2)');
  const caller = fixture.member('caller');
  await assert.rejects(manager.handleCommand({ guild: fixture.guild, user: caller,
    options: { getSubcommand: () => 'create', getString: key => key === 'name' ? 'ALPHA' : null } }), /already exists/);
  await assert.rejects(manager.handleCommand({ guild: fixture.guild, user: first,
    options: { getSubcommand: () => 'set-name', getString: () => 'bravo' } }), /already exists/);
  assert.equal(fixture.created[0].name, 'Alpha');
});
