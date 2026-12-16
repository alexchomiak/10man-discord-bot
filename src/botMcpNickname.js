'use strict';

const { PermissionFlagsBits: P } = require('discord.js');
const { PartyError } = require('./partyManager');

function createNicknameTool({ getClient, broker, userId, guildId, guildIds = [guildId] }) {
  const allowed = new Set(guildIds.filter(Boolean));
  const above = (member, target) => member.roles.highest.comparePositionTo(target.roles.highest) > 0;
  return {
    name: 'set-bot-nickname',
    description: 'Set a server nickname for the primary bot or the selected streaming worker. Omit workerId for the primary bot and guildId for the home server. An empty nickname resets it. Requires Manage Nicknames and role hierarchy. Content-derived streaming nicknames can replace a manual nickname later.',
    inputSchema: {
      type: 'object',
      properties: {
        nickname: { type: 'string', maxLength: 32 },
        workerId: { type: 'string', minLength: 1, maxLength: 100 },
        guildId: { type: 'string', pattern: '^\\d{17,20}$' }
      },
      required: ['nickname'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async handler({ nickname, workerId, guildId: selectedGuildId = guildId }) {
      if (typeof nickname !== 'string' || nickname.length > 32) throw new PartyError('Provide a nickname of at most 32 characters; use an empty string to reset it.');
      if (!allowed.has(selectedGuildId)) throw new PartyError('Server is not enabled for MCP control.');
      if (workerId !== undefined && (typeof workerId !== 'string' || !workerId)) throw new PartyError('Provide a streaming worker ID.');
      const client = getClient();
      if (!client?.isReady()) throw new PartyError('Discord is reconnecting. Try again shortly.');
      const guild = client.guilds.cache.get(selectedGuildId);
      if (!guild?.available) throw new PartyError('Server is unavailable.');
      const targetUserId = workerId === undefined ? client.user.id : broker?.getWorker(workerId)?.userId;
      if (!targetUserId) throw new PartyError('Streaming worker is unavailable or has no verified Discord user ID.');
      // Refresh member permissions and roles rather than relying on cached authorization.
      const actor = await guild.members.fetch({ user: userId, force: true });
      const bot = await guild.members.fetchMe({ force: true });
      const target = targetUserId === bot.id ? bot : await guild.members.fetch({ user: targetUserId, force: true });
      if (!actor.permissions.has(P.ManageNicknames)) throw new PartyError('You need Manage Nicknames in this server.');
      if (target.id === guild.ownerId || actor.id !== guild.ownerId && !above(actor, target)) throw new PartyError('Your highest role must be above the target member.');
      if (target.id === bot.id) {
        if (!bot.permissions.has(P.ChangeNickname)) throw new PartyError('The primary bot needs Change Nickname in this server.');
      } else {
        if (!bot.permissions.has(P.ManageNicknames)) throw new PartyError('The primary bot needs Manage Nicknames in this server.');
        if (!above(bot, target)) throw new PartyError('The primary bot’s highest role must be above the target member.');
      }
      await target.setNickname(nickname === '' ? null : nickname, 'MCP bot nickname administration');
      return { guildId: selectedGuildId, userId: target.id, ...(workerId === undefined ? {} : { workerId }), nickname: nickname || null };
    }
  };
}

module.exports = { createNicknameTool };
