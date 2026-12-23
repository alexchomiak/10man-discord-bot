'use strict';

const { PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { PartyError } = require('./partyManager');
const snowflake = { type: 'string', pattern: '^\\d{17,20}$' };
const nameOption = { type: 'string', minLength: 1, maxLength: 100 };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

function createVoiceTools({ getClient, partyManager, userId, dotId, guildIds = [] }) {
  const allowed = new Set(guildIds);
  async function context(guildId) {
    if (!allowed.has(guildId)) throw new Error('Server is not enabled for MCP control.');
    const client = getClient();
    if (!client.isReady()) throw new PartyError('Discord is reconnecting. Try again shortly.');
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) throw new Error('Server is unavailable.');
    const actor = await guild.members.fetch(userId);
    const bot = guild.members.me || await guild.members.fetchMe();
    return { guild, actor, bot };
  }
  const schema = (properties, required = []) => ({ type: 'object', properties: { guildId: snowflake, ...properties }, required: [...required], additionalProperties: false });
  function canMove(channel, actor, bot) {
    if (!channel?.permissionsFor(actor)?.has([P.ViewChannel, P.MoveMembers]) || !channel.permissionsFor(bot)?.has(P.MoveMembers)) throw new PartyError('You and the bot need Move Members in the source channel.');
  }
  const cleanName = value => {
    const name = value.trim();
    if (!name || /[\p{Cc}]/u.test(name)) throw new PartyError('Provide a nonempty party name without control characters.');
    return name;
  };
  const requireParties = () => {
    if (!partyManager.db || partyManager.closed) throw new PartyError('Party management is unavailable.');
  };
  const dotCommands = dotId ? [{
    name: 'leave',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: write,
    async handler() {
      const { guild, actor, bot } = await context(guildIds[0]);
      if (!/^\d{17,20}$/.test(dotId) || dotId === userId || dotId === bot.id) {
        throw new PartyError('Configure a separate Discord account for Dot.');
      }
      const dot = await guild.members.fetch(dotId);
      if (!dot.voice.channelId) return { ok: true, noOp: true };
      canMove(dot.voice.channel, actor, bot);
      await dot.voice.disconnect('MCP Dot leave');
      return { ok: true };
    }
  }] : [];
  return [...dotCommands, {
    name: 'voice-list', description: 'List voice channels and current members in an enabled server, including the configured user’s current channel.',
    inputSchema: schema({}), annotations: { readOnlyHint: true },
    async handler({ guildId = guildIds[0] }) {
      const { guild, actor } = await context(guildId);
      const channels = await guild.channels.fetch();
      return { currentChannelId: actor.voice.channelId, channels: [...channels.values()].filter(c => c && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type) && c.permissionsFor(actor)?.has(P.ViewChannel)).map(c => ({ id: c.id, name: c.name, members: [...guild.voiceStates.cache.values()].filter(s => s.channelId === c.id).map(s => ({ id: s.id, name: s.member?.displayName || s.id, bot: s.member?.user?.bot === true })) })) };
    }
  }, {
    name: 'bot-command', description: 'Create a party as the configured operator. The operator stays in their current channel by default.',
    inputSchema: schema({ command: { type: 'string', enum: ['party-create'] }, name: nameOption, private: { type: 'boolean' }, moveCreator: { type: 'boolean' } }, ['command', 'name']),
    annotations: write,
    async handler({ guildId = guildIds[0], name, private: privateParty = false, moveCreator = false }) {
      const { actor } = await context(guildId);
      return partyManager.serialize(async () => {
        requireParties();
        const channel = await partyManager.create(actor, privateParty, null, cleanName(name), { moveCreator });
        return { channelId: channel.id, name: channel.name, private: privateParty };
      });
    }
  }, {
    name: 'voice-move', description: 'Move specified connected members to an accessible voice channel. Returns individual results so partial failures can be reviewed.',
    inputSchema: schema({ sourceChannelId: snowflake, channelId: snowflake, userIds: { type: 'array', items: snowflake, minItems: 1, maxItems: 50, uniqueItems: true } }, ['sourceChannelId', 'channelId', 'userIds']),
    annotations: write,
    async handler({ guildId = guildIds[0], sourceChannelId, channelId, userIds }) {
      const { guild, actor, bot } = await context(guildId);
      const destination = await guild.channels.fetch(channelId);
      if (!destination || channelId === partyManager.config.partyLobbyChannelId || destination.type !== ChannelType.GuildVoice || !destination.permissionsFor(actor)?.has([P.ViewChannel, P.Connect]) || !destination.permissionsFor(bot)?.has([P.ViewChannel, P.Connect])) throw new PartyError('Destination voice channel is unavailable.');
      const results = [];
      for (const id of userIds) {
        try {
          const member = await guild.members.fetch(id);
          const source = member.voice.channel;
          if (source?.id !== sourceChannelId) throw new PartyError('Member left the source channel.');
          canMove(source, actor, bot);
          await member.voice.setChannel(destination, 'MCP voice move');
          results.push({ userId: id, moved: true });
        } catch (error) { results.push({ userId: id, moved: false, error: error instanceof PartyError ? error.message : 'Discord rejected the move.' }); }
      }
      return { results };
    }
  }, {
    name: 'party-split', description: 'Create two public parties owned by the configured operator and evenly split the humans in their current voice channel. Partial failures are reported.',
    inputSchema: schema({ names: { type: 'array', items: nameOption, minItems: 2, maxItems: 2 } }, ['names']),
    annotations: write,
    async handler({ guildId = guildIds[0], names }) {
      const { guild, actor, bot } = await context(guildId);
      const source = actor.voice.channel;
      const cleanNames = names.map(cleanName);
      return partyManager.serialize(async () => {
        requireParties();
        if (!source || source.id === partyManager.config.partyLobbyChannelId || actor.voice.channelId !== source.id) throw new PartyError('Join the voice channel you want to split first.');
        canMove(source, actor, bot);
        const members = [actor, ...[...source.members.values()].filter(m => !m.user.bot && m.id !== actor.id)];
        if (members.length < 2 || members.length > 50) throw new PartyError('A split requires 2–50 people in your current voice channel.');
        const lobby = await partyManager.lobby(guild);
        const parent = partyManager.config.partyCategoryId || lobby.parentId || null;
        const taken = partyManager.occupiedNames(await guild.channels.fetch(), parent);
        for (const name of cleanNames) {
          const key = partyManager.displayName(name).toLowerCase();
          if (taken.has(key)) throw new PartyError('Choose two different party names that are available in the party category.');
          taken.add(key);
        }
        if (actor.voice.channelId !== source.id) throw new PartyError('You left the source channel.');
        const channels = [];
        const parties = () => channels.map(c => ({ id: c.id, name: c.name, ownerId: actor.id }));
        try {
          for (const name of cleanNames) channels.push(await partyManager.create(actor, false, null, name, { moveCreator: false }));
        } catch {
          return { parties: parties(), results: [], error: 'Could not create both parties. Nobody was moved. Empty parties are cleaned up automatically.' };
        }
        const results = [];
        for (let i = 0; i < members.length; i++) {
          const member = members[i];
          const target = channels[i % 2];
          try {
            if (member.voice.channelId !== source.id) throw new PartyError('Member left the source channel.');
            await member.voice.setChannel(target, 'MCP party split');
            results.push({ userId: member.id, channelId: target.id, moved: true });
          } catch (error) { results.push({ userId: member.id, moved: false, error: error instanceof PartyError ? error.message : 'Discord rejected the move.' }); }
        }
        return { parties: parties(), results };
      });
    }
  }];
}
module.exports = { createVoiceTools };
