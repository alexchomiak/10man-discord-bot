'use strict';
const Database = require('better-sqlite3');
const { randomUUID } = require('node:crypto');
const { ChannelType, PermissionFlagsBits: P } = require('discord.js');

class PartyError extends Error {
  constructor(message) { super(message); this.name = 'PartyError'; }
}

class PartyManager {
  constructor(config) {
    this.config = config;
    this.queue = Promise.resolve();
    this.closed = false;
    this.unavailableShards = new Set();
  }
  displayName(name) {
    const full = String(this.config.partyNamePrefix || '') + name;
    let result = full.slice(0, 100);
    if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
    return result;
  }
  occupiedNames(channels, parent, excludeId) {
    return new Set([...channels.values()].filter(channel => channel && channel.id !== excludeId &&
      (channel.parentId || null) === (parent || null) &&
      [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type))
      .map(channel => String(channel.name || '').toLowerCase()));
  }
  numberedName(name, number) {
    const suffix = ` (${number})`;
    let base = name.slice(0, 100 - suffix.length);
    if (/[\uD800-\uDBFF]$/.test(base)) base = base.slice(0, -1);
    return base + suffix;
  }
  serialize(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }
  async start(client) {
    this.client = client;
    if (this.db || this.closed) return;
    const minutes = Number(this.config.partyCleanupIntervalMinutes ?? 15);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new PartyError('Invalid party cleanup interval');
    this.listeners = [
      ['shardDisconnect', (_event, id) => this.unavailableShards.add(id)],
      ['shardReconnecting', id => this.unavailableShards.add(id)],
      ['shardReady', id => this.unavailableShards.delete(id)],
      ['shardResume', id => this.unavailableShards.delete(id)]
    ];
    try {
      if (this.config.sqlitePath !== ':memory:') require('node:fs').mkdirSync(require('node:path').dirname(this.config.sqlitePath), { recursive: true });
      this.db = new Database(this.config.sqlitePath);
      this.db.exec(`CREATE TABLE IF NOT EXISTS voice_parties (
        id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        channel_id TEXT, role_id TEXT, private INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)`);
      this.db.exec('CREATE TABLE IF NOT EXISTS voice_party_names (guild_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL)');
    } catch (error) {
      this.db?.close();
      this.db = null;
      throw error;
    }
    for (const [event, listener] of this.listeners) client.on?.(event, listener);
    await this.cleanup();
    if (this.closed) return;
    this.timer = setInterval(() => {
      if (this.sweepPending) return;
      this.sweepPending = true;
      void this.cleanup().catch(error => console.error('[party] cleanup failed', error))
        .finally(() => { this.sweepPending = false; });
    }, minutes * 60000);
    this.timer.unref();
  }
  cleanup() {
    return this.serialize(async () => {
      if (this.closed || !this.db || !this.client.isReady()) return;
      const snapshots = new Map();
      for (const row of this.db.prepare('SELECT * FROM voice_parties').all()) {
        if (row.created_at && Date.now() - row.created_at < Number(this.config.partyCleanupIntervalMinutes ?? 15) * 60000) continue;
        const guild = this.client.guilds.cache.get(row.guild_id);
        if (!guild || !guild.available || this.unavailableShards.has(guild.shardId)) continue;
        try {
          if (!snapshots.has(guild.id)) snapshots.set(guild.id, { channels: await guild.channels.fetch(), roles: null });
          const snapshot = snapshots.get(guild.id);
          const marker = `party-${row.id}`;
          const channel = row.channel_id ? snapshot.channels.get(row.channel_id)
            : [...snapshot.channels.values()].find(item => item?.name === marker && item.type === ChannelType.GuildVoice);
          if (this.closed || !guild.available || !this.client.isReady() || this.unavailableShards.has(guild.shardId)) continue;
          if (channel) {
            if (channel.type !== ChannelType.GuildVoice) continue;
            if ([...guild.voiceStates.cache.values()].some(state => state.channelId === channel.id)) continue;
            await channel.delete('Empty party cleanup');
            snapshot.channels.delete(channel.id);
          }
          if (row.private) {
            snapshot.roles ??= await guild.roles.fetch();
            const role = row.role_id ? snapshot.roles.get(row.role_id)
              : [...snapshot.roles.values()].find(item => item.name === marker);
            if (role) {
              await role.delete('Empty party cleanup');
              snapshot.roles.delete(role.id);
            }
          }
          this.db.prepare('DELETE FROM voice_parties WHERE id = ?').run(row.id);
        } catch (error) { console.error('[party] cleanup retry required', row.id, error.code || error.message); }
      }
    });
  }
  async create(member, privateParty, invitee, explicitName = null, { managedSplit = false } = {}) {
    const guild = member.guild;
    const sourceChannelId = member.voice.channelId;
    const lobby = await this.lobby(guild);
    if (!explicitName && !privateParty && (sourceChannelId !== lobby.id || member.voice.channelId !== sourceChannelId)) return null;
    const parent = this.config.partyCategoryId || lobby.parentId || null;
    if (parent) {
      const category = await guild.channels.fetch(parent);
      if (!category || category.type !== ChannelType.GuildCategory || category.guildId !== guild.id) throw new PartyError('The party category is unavailable.');
    }
    const existing = this.db.prepare('SELECT * FROM voice_parties WHERE guild_id = ? AND owner_id = ?').all(guild.id, member.id);
    if (existing.length && !managedSplit) {
      const row = existing[0];
      if (!explicitName && !privateParty && !row.private && row.channel_id) {
        const channel = await guild.channels.fetch(row.channel_id);
        if (channel && member.voice.channelId === sourceChannelId) await member.voice.setChannel(channel);
        return channel;
      }
      throw new PartyError('You already own a party. Join it before managing it.');
    }
    const id = randomUUID();
    const marker = `party-${id}`;
    const configuredNames = (this.config.partyNames || []).map(name => String(name).replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 100)).filter(Boolean);
    const names = configuredNames.length ? configuredNames : ['Alpha', 'Bravo', 'Charlie', 'Delta'];
    const occupied = this.occupiedNames(await guild.channels.fetch(), parent);
    if (!explicitName && !privateParty && (sourceChannelId !== lobby.id || member.voice.channelId !== sourceChannelId)) return null;
    const cursor = this.db.prepare('SELECT cursor FROM voice_party_names WHERE guild_id = ?').get(guild.id)?.cursor || 0;
    let nextCursor = cursor;
    let name = explicitName ? this.displayName(explicitName) : null;
    if (explicitName && occupied.has(name.toLowerCase())) throw new PartyError('A voice channel with that name already exists in this category.');
    if (!explicitName) {
      for (let offset = 0; offset < names.length; offset++) {
        const index = (cursor + offset) % names.length;
        const candidate = this.displayName(names[index]);
        if (occupied.has(candidate.toLowerCase())) continue;
        name = candidate;
        nextCursor = (index + 1) % names.length;
        break;
      }
      if (!name) {
        const base = this.displayName(names[cursor % names.length]);
        let number = 2;
        do { name = this.numberedName(base, number++); } while (occupied.has(name.toLowerCase()));
        nextCursor = (cursor + 1) % names.length;
      }
    }
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO voice_parties (id,guild_id,owner_id,private,created_at) VALUES (?,?,?,?,?)').run(id, guild.id, member.id, privateParty ? 1 : 0, 0);
      if (!explicitName) this.db.prepare('INSERT INTO voice_party_names (guild_id,cursor) VALUES (?,?) ON CONFLICT(guild_id) DO UPDATE SET cursor = excluded.cursor').run(guild.id, nextCursor);
    })();
    let role;
    if (privateParty) {
      role = await guild.roles.create({ name: marker, permissions: [], mentionable: false, hoist: false, reason: 'Private party' });
      this.db.prepare('UPDATE voice_parties SET role_id = ? WHERE id = ?').run(role.id, id);
      await member.roles.add(role);
      if (invitee) await invitee.roles.add(role);
    }
    const bot = guild.members.me || await guild.members.fetchMe();
    const allow = [P.ViewChannel, P.Connect, P.Speak];
    const channel = await guild.channels.create({ name: marker, type: ChannelType.GuildVoice,
      parent,
      permissionOverwrites: [
        { id: guild.id, type: 0, ...(privateParty ? { deny: [P.ViewChannel, P.Connect] } : { allow }) },
        { id: bot.id, type: 1, allow: [...allow, P.MoveMembers, P.ManageChannels] },
        ...(role ? [{ id: role.id, type: 0, allow }] : [])
      ], reason: 'Create party' });
    this.db.prepare('UPDATE voice_parties SET channel_id = ? WHERE id = ?').run(channel.id, id);
    const siblings = [...(await guild.channels.fetch()).values()].filter(item => item && item.id !== channel.id && item.parentId === parent && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(item.type)).sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const lobbyIndex = siblings.findIndex(item => item.id === lobby.id);
    await channel.setPosition(lobbyIndex >= 0 ? lobbyIndex + 1 : 0);
    await channel.setName(name);
    if (!managedSplit && sourceChannelId && member.voice.channelId === sourceChannelId) {
      try { await member.voice.setChannel(channel); }
      catch (error) {
        if (!privateParty && !explicitName) throw error;
        console.error('[party] owner move failed', id, error.code || error.message);
      }
    }
    if (managedSplit || !sourceChannelId) this.db.prepare('UPDATE voice_parties SET created_at = ? WHERE id = ?').run(Date.now(), id);
    return channel;
  }
  async lobby(guild) {
    if (!this.config.partyLobbyChannelId) throw new PartyError('Party lobby is not configured.');
    const lobby = await this.client.channels.fetch(this.config.partyLobbyChannelId);
    if (!lobby || lobby.type !== ChannelType.GuildVoice || lobby.guildId !== guild.id) throw new PartyError('Parties are unavailable in this server.');
    return lobby;
  }
  async handleVoiceStateUpdate(oldState, newState) {
    if (this.closed || !this.db || !newState.member || newState.member.user.bot || oldState.channelId === newState.channelId || newState.channelId !== this.config.partyLobbyChannelId) return;
    return this.serialize(async () => {
      if (this.closed || !this.db) return;
      if (newState.member.voice.channelId !== this.config.partyLobbyChannelId) return;
      await this.create(newState.member, false);
    });
  }
  async handleCommand(interaction) {
    if (this.closed || !this.db) throw new PartyError('Party lobby is not configured.');
    return this.serialize(async () => {
      if (this.closed || !this.db) throw new PartyError('Parties are shutting down.');
      if (!interaction.guild) throw new PartyError('Use this command in the server.');
      await this.lobby(interaction.guild);
      const member = await interaction.guild.members.fetch(interaction.user.id);
      if (interaction.options.getSubcommand() === 'create') {
        const name = interaction.options.getString('name', true).trim();
        const privacy = interaction.options.getString('private') ?? 'false';
        if (!name || name.length > 100 || /[\p{Cc}]/u.test(name)) throw new PartyError('Use a name between 1 and 100 characters without control characters.');
        if (!['true', 'false'].includes(privacy)) throw new PartyError('Choose true or false for private.');
        const channel = await this.create(member, privacy === 'true', null, name);
        return `Party created in <#${channel.id}>.`;
      }
      const row = this.db.prepare('SELECT * FROM voice_parties WHERE channel_id = ?').get(member.voice.channelId || '');
      if (row && row.owner_id !== member.id) throw new PartyError('Only the party owner can manage this party.');
      if (interaction.options.getSubcommand() === 'set-name') {
        if (!row) throw new PartyError('Join your party first.');
        const name = interaction.options.getString('name', true).trim();
        if (!name || name.length > 100) throw new PartyError('Use a name between 1 and 100 characters.');
        const channel = member.voice.channel;
        if (!channel || channel.id !== row.channel_id) throw new PartyError('Join your party first.');
        const finalName = this.displayName(name);
        const occupied = this.occupiedNames(await interaction.guild.channels.fetch(), channel.parentId, channel.id);
        if (occupied.has(finalName.toLowerCase())) throw new PartyError('A voice channel with that name already exists in this category.');
        await channel.setName(finalName);
        return 'Party name updated.';
      }
      const user = interaction.options.getUser('user', true);
      const invitee = await interaction.guild.members.fetch(user.id);
      if (user.bot || user.id === member.id) throw new PartyError('Invite another person.');
      if (row) {
        if (!row.private) throw new PartyError('This party is public. Start a private party from another voice channel.');
        await invitee.roles.add(row.role_id);
        return `Invited ${user.username} to your party.`;
      }
      const channel = await this.create(member, true, invitee);
      return `Private party created in <#${channel.id}>. ${user.username} can now see and join it.`;
    });
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const [event, listener] of this.listeners || []) this.client.off?.(event, listener);
    await this.queue;
    this.db?.close();
    this.db = null;
  }
}
module.exports = { PartyManager, PartyError };
