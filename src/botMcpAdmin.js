'use strict';

const { PermissionFlagsBits: P, ChannelType, PermissionsBitField } = require('discord.js');
const { PartyError } = require('./partyManager');
const id = { type: 'string', pattern: '^\\d{17,20}$' };
const name = { type: 'string', minLength: 1, maxLength: 100 };
const permissionNames = Object.keys(P);
const permissions = { type: 'array', items: { type: 'string', enum: permissionNames }, uniqueItems: true };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const channelTypes = { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, category: ChannelType.GuildCategory };

function createAdminTools({ getClient, userId, guildId, guildIds = [guildId] }) {
  const schema = (properties, required = []) => ({ type: 'object', properties: { guildId: id, ...properties }, required, additionalProperties: false });
  const fail = message => { throw new PartyError(message); };
  async function context(requested = guildId) {
    if (!requested || !guildIds.includes(requested)) fail('Administration is restricted to configured servers.');
    const client = getClient();
    if (!client?.isReady()) fail('Discord is reconnecting. Try again shortly.');
    const guild = client.guilds.cache.get(requested);
    if (!guild?.available) fail('Server is unavailable.');
    const actor = await guild.members.fetch({ user: userId, force: true });
    const bot = await guild.members.fetchMe({ force: true });
    return { guild, actor, bot };
  }
  function requirePermission(ctx, permission, channel) {
    for (const member of [ctx.actor, ctx.bot]) {
      const effective = channel ? channel.permissionsFor(member) : member.permissions;
      if (!effective?.has(permission)) fail('You and the bot need the required Discord permissions.');
    }
  }
  function below(ctx, role) {
    if (!role || role.id === ctx.guild.id || role.managed || role.comparePositionTo(ctx.bot.roles.highest) >= 0 || (ctx.actor.id !== ctx.guild.ownerId && role.comparePositionTo(ctx.actor.roles.highest) >= 0)) fail('Role must be unmanaged and below both your and the bot’s highest roles.');
  }
  function permittedBits(ctx, names) {
    if (!Array.isArray(names) || names.some(key => !permissionNames.includes(key))) fail('Use supported named Discord permissions.');
    const bits = new PermissionsBitField(names.map(key => P[key]));
    for (const member of [ctx.actor, ctx.bot]) if (!member.permissions.has(bits)) fail('Role permissions must be held by both you and the bot.');
    return bits;
  }
  function cleanName(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\p{Cc}]/u.test(value)) fail('Provide a name of 1–100 characters without control characters.');
    return value.trim();
  }
  async function channel(ctx, channelId) {
    const result = await ctx.guild.channels.fetch(channelId);
    if (!result || result.guild?.id !== ctx.guild.id) fail('Channel is unavailable in the selected server.');
    requirePermission(ctx, [P.ViewChannel, P.ManageChannels], result);
    return result;
  }
  async function parent(ctx, parentId) {
    const result = await channel(ctx, parentId);
    if (result.type !== ChannelType.GuildCategory) fail('Parent must be a category.');
    return result;
  }
  const roleData = role => ({ id: role.id, name: role.name, color: role.color, hoist: role.hoist, mentionable: role.mentionable, permissions: role.permissions.toArray(), position: role.position, managed: role.managed });
  const channelData = c => ({ id: c.id, name: c.name, type: c.type, parentId: c.parentId });
  const operation = (toolName, description, properties, required, handler, readOnly = false, constraints = {}) => ({ name: toolName, description, inputSchema: { ...schema(properties, required), ...constraints }, annotations: readOnly ? { readOnlyHint: true } : write, handler });
  // Discord stores raw positions and uses snowflake age to break ties. Sort
  // the fresh REST response rather than relying on the guild's role cache.
  const orderedRoles = roles => [...roles.values()].sort((a, b) =>
    (a.rawPosition ?? a.position) - (b.rawPosition ?? b.position) ||
    (BigInt(a.id) > BigInt(b.id) ? -1 : BigInt(a.id) < BigInt(b.id) ? 1 : 0));
  const roleFields = { name, color: { type: 'integer', minimum: 0, maximum: 16777215 }, hoist: { type: 'boolean' }, mentionable: { type: 'boolean' }, permissions };
  const channelFields = { name, parentId: id, topic: { type: 'string', maxLength: 1024 }, nsfw: { type: 'boolean' }, userLimit: { type: 'integer', minimum: 0, maximum: 99 } };
  return [
    operation('search-members', 'Find guild members by username or server nickname prefix, including members outside voice. Returns matching identities for explicit selection.', { query: { type: 'string', minLength: 1, maxLength: 100 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['guildId', 'query'], async args => {
      const ctx = await context(args.guildId);
      const query = args.query?.trim();
      if (!query) fail('Provide a member name to search.');
      const matches = await ctx.guild.members.search({ query, limit: args.limit ?? 20, cache: false });
      return { members: [...matches.values()].map(member => ({ userId: member.id, username: member.user.username,
        displayName: member.displayName, nickname: member.nickname ?? null, bot: member.user.bot === true })) };
    }, true),
    operation('list-roles', 'List roles in the selected server.', {}, [], async args => {
      const ctx = await context(args.guildId); requirePermission(ctx, P.ManageRoles);
      return { roles: [...(await ctx.guild.roles.fetch()).values()].map(roleData) };
    }, true),
    operation('move-role', 'Move an existing unmanaged role immediately above or below exactly one anchor in the selected server. Preserves the relative order of all other roles.', { roleId: id, aboveRoleId: id, belowRoleId: id }, ['guildId', 'roleId'], async args => {
      if ((args.aboveRoleId === undefined) === (args.belowRoleId === undefined)) fail('Provide exactly one of aboveRoleId or belowRoleId.');
      const ctx = await context(args.guildId);
      const roles = await ctx.guild.roles.fetch();
      requirePermission(ctx, P.ManageRoles);
      const target = roles.get(args.roleId);
      const anchor = roles.get(args.aboveRoleId ?? args.belowRoleId);
      if (!target || !anchor || target.guild?.id !== ctx.guild.id || anchor.guild?.id !== ctx.guild.id) fail('Both roles must belong to the selected server.');
      if (target.id === anchor.id) fail('Choose an anchor different from the target role.');
      if (anchor.id === ctx.guild.id) fail('Choose an anchor other than @everyone.');
      below(ctx, target);
      for (const principal of [ctx.actor, ctx.bot]) if (!principal.permissions.has(target.permissions)) fail('You and the bot must hold every permission in the existing role.');
      const original = orderedRoles(roles);
      if (original[0]?.id !== ctx.guild.id) fail('Discord returned an unexpected role hierarchy. Try again shortly.');
      const desired = original.filter(role => role.id !== target.id);
      const destination = desired.findIndex(role => role.id === anchor.id) + Number(args.aboveRoleId !== undefined);
      desired.splice(destination, 0, target);
      const from = original.findIndex(role => role.id === target.id);
      const ceiling = Math.min(original.findIndex(role => role.id === ctx.bot.roles.highest.id),
        ctx.actor.id === ctx.guild.ownerId ? original.length : original.findIndex(role => role.id === ctx.actor.roles.highest.id));
      if (destination < 1 || from >= ceiling || destination >= ceiling) fail('Destination must be above @everyone and below both your and the bot’s highest roles.');
      if (from !== destination) {
        // Only the target changes relative order. Reassign positions in the
        // affected interval so intervening roles shift without swapping order.
        let start = Math.min(from, destination);
        let end = Math.max(from, destination);
        const positionOf = role => role.rawPosition ?? role.position;
        // Expand across tied positions when necessary. Keep the entire batch
        // strictly between its unchanged neighbors and below the ceiling.
        const hasRoom = () => positionOf(original[end + 1]) - positionOf(original[start - 1]) - 1 >= end - start + 1;
        while (!hasRoom() && end + 1 < ceiling) end++;
        while (!hasRoom() && start > 1) start--;
        if (!hasRoom()) fail('The move cannot be placed safely below the role hierarchy ceiling.');
        const firstPosition = Math.min(Math.max(positionOf(original[start]), positionOf(original[start - 1]) + 1),
          positionOf(original[end + 1]) - (end - start + 1));
        const updates = desired.slice(start, end + 1).map((role, offset) => ({ role: role.id, position: firstPosition + offset }));
        await ctx.guild.roles.setPositions(updates);
      }
      const fresh = orderedRoles(await ctx.guild.roles.fetch());
      if (fresh.length !== desired.length || fresh.some((role, index) => role.id !== desired[index].id)) fail('Discord did not confirm the requested role order. Read list-roles before retrying.');
      return { roleId: target.id, position: fresh.findIndex(role => role.id === target.id), anchorRoleId: anchor.id, verified: true };
    }, false, { oneOf: [{ type: 'object', required: ['aboveRoleId'] }, { type: 'object', required: ['belowRoleId'] }] }),
    ...['create', 'edit', 'delete'].map(action => operation(`${action}-role`, `${action} an unmanaged role below your and the bot’s highest roles. Permissions are named; new roles default to no permissions.`, action === 'delete' ? { roleId: id } : { ...(action === 'edit' ? { roleId: id } : {}), ...roleFields }, action === 'create' ? ['name'] : ['roleId'], async args => {
      const ctx = await context(args.guildId); requirePermission(ctx, P.ManageRoles);
      let role;
      if (action !== 'create') { role = await ctx.guild.roles.fetch(args.roleId, { force: true }); below(ctx, role); for (const principal of [ctx.actor, ctx.bot]) if (!principal.permissions.has(role.permissions)) fail('You and the bot must hold every permission in the existing role.'); }
      if (action === 'delete') { await role.delete('MCP administration'); return { roleId: role.id, deleted: true }; }
      const options = { reason: 'MCP administration' };
      for (const key of ['color', 'hoist', 'mentionable']) if (args[key] !== undefined) options[key] = args[key];
      if (args.name !== undefined) options.name = cleanName(args.name);
      if (args.permissions !== undefined) options.permissions = permittedBits(ctx, args.permissions);
      else if (action === 'create') options.permissions = [];
      if (action === 'edit' && Object.keys(options).length === 1) fail('Provide at least one role field to edit.');
      const result = action === 'create' ? await ctx.guild.roles.create(options) : await role.edit(options);
      return { role: roleData(result) };
    })),
    ...['assign', 'remove'].map(action => operation(`${action}-role`, `${action} a role for a member below both your and the bot’s highest roles.`, { roleId: id, userId: id }, ['roleId', 'userId'], async args => {
      const ctx = await context(args.guildId); requirePermission(ctx, P.ManageRoles);
      const role = await ctx.guild.roles.fetch(args.roleId, { force: true }); below(ctx, role);
      const member = await ctx.guild.members.fetch({ user: args.userId, force: true });
      if (member.id === ctx.guild.ownerId || member.roles.highest.comparePositionTo(ctx.bot.roles.highest) >= 0 || (ctx.actor.id !== ctx.guild.ownerId && member.roles.highest.comparePositionTo(ctx.actor.roles.highest) >= 0)) fail('Member must be below both your and the bot’s highest roles.');
      if (action === 'assign') for (const principal of [ctx.actor, ctx.bot]) if (!principal.permissions.has(role.permissions)) fail('You and the bot must hold every permission in the assigned role.');
      await member.roles[action === 'assign' ? 'add' : 'remove'](role, 'MCP administration');
      return { userId: member.id, roleId: role.id, assigned: action === 'assign' };
    })),
    operation('list-channels', 'List selected server channels visible to you and the bot.', {}, [], async args => {
      const ctx = await context(args.guildId);
      return { channels: [...(await ctx.guild.channels.fetch()).values()].filter(c => c && c.permissionsFor(ctx.actor)?.has(P.ViewChannel) && c.permissionsFor(ctx.bot)?.has(P.ViewChannel)).map(channelData) };
    }, true),
    ...['create', 'edit', 'delete'].map(action => operation(`${action}-channel`, `${action} a text channel, voice channel or category in the selected server. A supplied parentId must identify a category.`, action === 'delete' ? { channelId: id } : { ...(action === 'edit' ? { channelId: id } : { type: { type: 'string', enum: Object.keys(channelTypes) } }), ...channelFields }, action === 'create' ? ['name', 'type'] : ['channelId'], async args => {
      const ctx = await context(args.guildId);
      let target;
      if (action === 'create' && args.parentId === undefined) requirePermission(ctx, P.ManageChannels);
      if (action !== 'create') { target = await channel(ctx, args.channelId); if (!Object.values(channelTypes).includes(target.type)) fail('Only text channels, voice channels and categories are supported.'); }
      if (action === 'delete') { await target.delete('MCP administration'); return { channelId: target.id, deleted: true }; }
      const type = target?.type ?? channelTypes[args.type];
      if (type === undefined) fail('Choose text, voice or category.');
      const options = { reason: 'MCP administration' };
      if (args.name !== undefined) options.name = cleanName(args.name);
      if (args.parentId !== undefined) {
        if (type === ChannelType.GuildCategory) fail('Categories cannot have parents.');
        await parent(ctx, args.parentId); options.parent = args.parentId;
        if (action === 'edit') options.lockPermissions = false;
      }
      for (const key of ['topic', 'nsfw', 'userLimit']) if (args[key] !== undefined) {
        if ((key === 'userLimit' && type !== ChannelType.GuildVoice) || (key === 'topic' && type !== ChannelType.GuildText) || (key === 'nsfw' && type === ChannelType.GuildCategory)) fail('Option is unsupported for this channel type.');
        options[key] = args[key];
      }
      if (action === 'edit' && Object.keys(options).length === 1) fail('Provide at least one channel field to edit.');
      if (action === 'create') options.type = type;
      const result = action === 'create' ? await ctx.guild.channels.create(options) : await target.edit(options);
      return { channel: channelData(result) };
    })),
    operation('send-message', 'Post a message as the primary bot in a visible selected server text channel. Mentions do not notify anyone.', { channelId: id, content: { type: 'string', minLength: 1, maxLength: 2000 } }, ['channelId', 'content'], async args => {
      const ctx = await context(args.guildId);
      const target = await ctx.guild.channels.fetch(args.channelId);
      if (!target || target.guild?.id !== ctx.guild.id || target.type !== ChannelType.GuildText) fail('Choose a selected server text channel.');
      requirePermission(ctx, [P.ViewChannel, P.SendMessages], target);
      if (typeof args.content !== 'string' || !args.content.trim() || args.content.length > 2000) fail('Message content must contain 1–2000 characters.');
      const message = await target.send({ content: args.content, allowedMentions: { parse: [], repliedUser: false } });
      return { messageId: message.id, channelId: target.id };
    })
  ];
}
module.exports = { createAdminTools };
