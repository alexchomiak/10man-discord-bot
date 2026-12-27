'use strict';

const { createBotMcp, createOAuthIntrospectionAuthenticator } = require('./botMcp');
const { createVoiceTools } = require('./botMcpVoice');
const { createAdminTools } = require('./botMcpAdmin');
const { createNicknameTool } = require('./botMcpNickname');
const { createScheduleTools } = require('./botMcpSchedules');
const { createContentSearch } = require('./botMcpContent');
const { createControlTool } = require('./botMcpControl');
const { PermissionFlagsBits } = require('discord.js');
const { PartyError } = require('./partyManager');
const { createJellyfinCatalog } = require('./jellyfinCatalog');

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a clean HTTPS URL.');
  }
  return url;
}

function configureBotMcp({ env = process.env, getClient, partyManager, broker, schedules, fetchImpl, controlOnly = false }) {
  if (!controlOnly && (!env.MCP_ENABLED || env.MCP_ENABLED === 'false')) return null;
  if (!controlOnly && env.MCP_ENABLED !== 'true') {
    const error = new Error('Invalid MCP configuration.');
    error.missingSettings = [];
    error.invalidSettings = ['MCP_ENABLED'];
    throw error;
  }
  const required = ['MCP_RESOURCE_URL', 'MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_USER_ID',
    'MCP_OAUTH_ISSUER', 'MCP_OAUTH_INTROSPECTION_URL', 'MCP_OAUTH_CLIENT_ID',
    'MCP_OAUTH_CLIENT_SECRET', 'MCP_OAUTH_SUBJECT'];
  const missingSettings = (controlOnly ? ['MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_USER_ID'] : required).filter(key => !env[key]);
  const invalidSettings = [];
  for (const key of ['MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_USER_ID']) {
    if (env[key] && !/^\d{17,20}$/.test(env[key])) invalidSettings.push(key);
  }
  for (const key of controlOnly ? [] : ['MCP_RESOURCE_URL', 'MCP_OAUTH_ISSUER', 'MCP_OAUTH_INTROSPECTION_URL']) {
    if (!env[key]) continue;
    try {
      const url = httpsUrl(env[key]);
      if (key === 'MCP_RESOURCE_URL' && url.pathname !== '/mcp') invalidSettings.push(key);
    } catch { invalidSettings.push(key); }
  }
  const extraGuildIds = [...new Set([env.STREAM_DASHBOARD_SERVER_IDS, env.MCP_DISCORD_GUILD_IDS].filter(Boolean).flatMap(value => value.split(',').map(id => id.trim()).filter(Boolean)))];
  const adminGuildIds = (env.MCP_DISCORD_ADMIN_GUILD_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
  for (const key of ['MCP_DISCORD_GUILD_IDS', 'MCP_DISCORD_ADMIN_GUILD_IDS', 'STREAM_DASHBOARD_SERVER_IDS']) {
    if (env[key] && env[key].split(',').some(id => id.trim() && !/^\d{17,20}$/.test(id.trim()))) invalidSettings.push(key);
  }
  const scope = env.MCP_OAUTH_SCOPE || 'bot:control';
  if (!controlOnly && !/^[A-Za-z0-9:._-]+$/.test(scope)) invalidSettings.push('MCP_OAUTH_SCOPE');
  if (missingSettings.length || invalidSettings.length) {
    const error = new Error('Invalid MCP configuration.');
    error.missingSettings = missingSettings;
    error.invalidSettings = invalidSettings;
    throw error;
  }
  const guildId = env.MCP_DISCORD_GUILD_ID;
  const userId = env.MCP_DISCORD_USER_ID;
  const discordAdmin = { getClient, broker, userId, guildId, guildIds: [...new Set([guildId, ...adminGuildIds])] };
  const guildIds = [...new Set([guildId, ...extraGuildIds])];
  const streamingGuildIds = extraGuildIds.length ? guildIds : null;
  async function workerChannels(workerId, requestContext = {}, refresh = false) {
    if (!broker.getWorker(workerId)?.capabilities?.includes('operator-channels')) return null;
    requestContext.workerChannels ||= new Map();
    requestContext.refreshedWorkers ||= new Set();
    if (refresh && requestContext.refreshedWorkers.has(workerId)) refresh = false;
    if (refresh) requestContext.refreshedWorkers.add(workerId);
    if (refresh || !requestContext.workerChannels.has(workerId)) requestContext.workerChannels.set(workerId, broker.request('operator-channels', { userId, ...(requestContext.targetUserId ? { targetUserId: requestContext.targetUserId } : {}), ...(streamingGuildIds ? { guildIds: streamingGuildIds } : {}), ...(refresh ? { refresh: true } : {}) }, workerId));
    const result = await requestContext.workerChannels.get(workerId);
    if (result?.cached === false) requestContext.refreshedWorkers.add(workerId);
    const channels = result?.ok ? (result.availableChannels || []).filter(channel => !streamingGuildIds || streamingGuildIds.includes(channel.guildId)) : [];
    if (requestContext.targetUserId && result?.targetVoice && channels.some(channel => channel.guildId === result.targetVoice.guildId && channel.id === result.targetVoice.channelId)) requestContext.targetVoice = { guildId: result.targetVoice.guildId, channelId: result.targetVoice.channelId };
    return channels;
  }
  async function canUseChannel(channelId, selectedGuildId = guildId, workerId, requestContext) {
    if (streamingGuildIds && !streamingGuildIds.includes(selectedGuildId)) return false;
    if (workerId) {
      let channels = await workerChannels(workerId, requestContext);
      if (channels && !channels.some(channel => channel.guildId === selectedGuildId && channel.id === channelId)) {
        channels = await workerChannels(workerId, requestContext, true);
      }
      if (channels) return channels.some(channel => channel.guildId === selectedGuildId && channel.id === channelId);
    }
    if (!guildIds.includes(selectedGuildId)) return false;
    const client = getClient();
    if (!client.isReady()) return false;
    const guild = client.guilds.cache.get(selectedGuildId);
    if (!guild?.available) {
      if (!workerId || !guildIds.includes(selectedGuildId)) return false;
      const voice = await workerVoice(workerId, requestContext);
      return voice?.guildId === selectedGuildId && voice?.channelId === channelId;
    }
    let actor;
    try { actor = await guild.members.fetch(userId); } catch { return false; }
    const channel = guild.channels.cache.get(channelId);
    return channel?.permissionsFor(actor)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) === true;
  }
  async function workerVoice(workerId, requestContext = {}) {
    if (!broker.getWorker(workerId)?.capabilities?.includes('operator-voice')) return null;
    if (!requestContext.operatorVoice) requestContext.operatorVoice = broker.request('operator-voice', { userId, guildIds }, workerId);
    const voice = await requestContext.operatorVoice;
    return voice?.ok && guildIds.includes(voice.guildId) ? { guildId: voice.guildId, channelId: voice.channelId } : null;
  }
  async function currentVoice(workerId, requestContext = {}, targetUserId) {
    if (targetUserId || broker.getWorker(workerId)?.capabilities?.includes('operator-channels')) {
      requestContext.targetUserId = targetUserId || userId;
      await workerChannels(workerId, requestContext);
      if (!requestContext.targetVoice) await workerChannels(workerId, requestContext, true);
      if (!requestContext.targetVoice) throw new PartyError('The selected worker could not find that user in an accessible voice channel. Supply an eligible guildId and channelId instead.');
      return requestContext.targetVoice;
    }
    const matches = [];
    const client = getClient();
    if (!client.isReady()) throw new PartyError('Discord is reconnecting. Try again shortly.');
    for (const id of streamingGuildIds || [...client.guilds.cache.keys()]) {
      const guild = client.guilds.cache.get(id);
      const channelId = guild?.voiceStates?.cache.get(userId)?.channelId;
      if (channelId && await canUseChannel(channelId, id)) matches.push({ guildId: id, channelId });
    }
    const remote = workerId ? await workerVoice(workerId, requestContext) : null;
    if (remote && !matches.some(item => item.guildId === remote.guildId && item.channelId === remote.channelId)) matches.push(remote);
    if (matches.length !== 1) throw new PartyError('The selected worker could not identify a single accessible voice channel for you. Check its server access or supply guildId and channelId.');
    return matches[0];
  }
  const resourceUrl = controlOnly ? null : httpsUrl(env.MCP_RESOURCE_URL);
  const jellyfin = createJellyfinCatalog({ baseUrl: env.JELLYFIN_BASE_URL || '', apiKey: env.JELLYFIN_API_KEY || '',
    userId: env.JELLYFIN_USER_ID || '', ...(fetchImpl ? { fetchImpl } : {}) });
  const content = resourceUrl && createContentSearch({ origin: resourceUrl.origin, jellyfin });
  const tool = createControlTool([
      ...createVoiceTools({ getClient, partyManager, guildIds: [guildId], userId, dotId: controlOnly ? undefined : env.DOT_DISCORD_USER_ID }),
      ...createAdminTools({ ...discordAdmin,
        sendDot: !controlOnly && env.DOT_ENABLED === 'true' ? require('./dotMessages').createDotSender() : undefined }),
      createNicknameTool(discordAdmin),
      ...createScheduleTools({ broker, schedules, allowedGuildIds: streamingGuildIds, scheduleGuildId: guildId, listWorkerChannels: workerChannels, currentVoice, voiceGuard: async (workerId, selectedGuildId, channelId, requestContext) => {
        const channels = await workerChannels(workerId, requestContext);
        if (channels) {
          if (!channels.some(channel => channel.guildId === selectedGuildId && channel.id === channelId)) throw new PartyError('Voice destination is unavailable.');
          return { operatorUserId: userId, operatorGuildId: selectedGuildId, operatorChannelId: channelId, operatorMustBePresent: false, ...(requestContext.targetUserId ? { targetUserId: requestContext.targetUserId } : {}) };
        }
        if (getClient().guilds.cache.get(selectedGuildId)?.available) return {};
        if (!await canUseChannel(channelId, selectedGuildId, workerId, requestContext)) throw new PartyError('Voice destination is unavailable.');
        return { operatorUserId: userId, operatorGuildId: selectedGuildId, operatorChannelId: channelId };
      },
        canUseChannel, lobbyId: partyManager.config.partyLobbyChannelId,
        jellyfin, content,
        shareTvBase: env.SHARETV_BASE, shareTvApiKey: env.SHARETV_API_KEY,
        shareTvCatalogPath: env.SHARETV_MCP_CATALOG_PATH })
    ]);
  if (controlOnly) return tool;
  const authenticate = createOAuthIntrospectionAuthenticator({
    resource: resourceUrl.href, introspectionUrl: env.MCP_OAUTH_INTROSPECTION_URL,
    issuer: env.MCP_OAUTH_ISSUER,
    clientId: env.MCP_OAUTH_CLIENT_ID, clientSecret: env.MCP_OAUTH_CLIENT_SECRET,
    subject: env.MCP_OAUTH_SUBJECT, scope, fetchImpl
  });
  return createBotMcp({ authenticate, resourceUrl: resourceUrl.href, authorizationServers: [env.MCP_OAUTH_ISSUER], scope, tools: [tool, content.tool] });
}

module.exports = { configureBotMcp };
