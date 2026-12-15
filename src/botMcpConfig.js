'use strict';

const { createBotMcp, createOAuthIntrospectionAuthenticator } = require('./botMcp');
const { createVoiceTools } = require('./botMcpVoice');
const { createScheduleTools } = require('./botMcpSchedules');
const { createControlTool } = require('./botMcpControl');
const { PermissionFlagsBits } = require('discord.js');

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a clean HTTPS URL.');
  }
  return url;
}

function configureBotMcp({ env = process.env, getClient, partyManager, broker, schedules, fetchImpl }) {
  if (!env.MCP_ENABLED || env.MCP_ENABLED === 'false') return null;
  if (env.MCP_ENABLED !== 'true') {
    const error = new Error('Invalid MCP configuration.');
    error.missingSettings = [];
    error.invalidSettings = ['MCP_ENABLED'];
    throw error;
  }
  const required = ['MCP_RESOURCE_URL', 'MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_USER_ID',
    'MCP_OAUTH_ISSUER', 'MCP_OAUTH_INTROSPECTION_URL', 'MCP_OAUTH_CLIENT_ID',
    'MCP_OAUTH_CLIENT_SECRET', 'MCP_OAUTH_SUBJECT'];
  const missingSettings = required.filter(key => !env[key]);
  const invalidSettings = [];
  for (const key of ['MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_USER_ID']) {
    if (env[key] && !/^\d{17,20}$/.test(env[key])) invalidSettings.push(key);
  }
  for (const key of ['MCP_RESOURCE_URL', 'MCP_OAUTH_ISSUER', 'MCP_OAUTH_INTROSPECTION_URL']) {
    if (!env[key]) continue;
    try {
      const url = httpsUrl(env[key]);
      if (key === 'MCP_RESOURCE_URL' && url.pathname !== '/mcp') invalidSettings.push(key);
    } catch { invalidSettings.push(key); }
  }
  const scope = env.MCP_OAUTH_SCOPE || 'bot:control';
  if (!/^[A-Za-z0-9:._-]+$/.test(scope)) invalidSettings.push('MCP_OAUTH_SCOPE');
  if (missingSettings.length || invalidSettings.length) {
    const error = new Error('Invalid MCP configuration.');
    error.missingSettings = missingSettings;
    error.invalidSettings = invalidSettings;
    throw error;
  }
  const guildId = env.MCP_DISCORD_GUILD_ID;
  const userId = env.MCP_DISCORD_USER_ID;
  const resourceUrl = httpsUrl(env.MCP_RESOURCE_URL);
  const authenticate = createOAuthIntrospectionAuthenticator({
    resource: resourceUrl.href, introspectionUrl: env.MCP_OAUTH_INTROSPECTION_URL,
    issuer: env.MCP_OAUTH_ISSUER,
    clientId: env.MCP_OAUTH_CLIENT_ID, clientSecret: env.MCP_OAUTH_CLIENT_SECRET,
    subject: env.MCP_OAUTH_SUBJECT, scope, fetchImpl
  });
  async function canUseChannel(channelId) {
    const client = getClient();
    if (!client.isReady()) return false;
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) return false;
    const actor = guild.members.cache.get(userId) || await guild.members.fetch(userId);
    const channel = guild.channels.cache.get(channelId);
    return channel?.permissionsFor(actor)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) === true;
  }
  return createBotMcp({
    authenticate, resourceUrl: resourceUrl.href, authorizationServers: [env.MCP_OAUTH_ISSUER], scope,
    tools: [createControlTool([
      ...createVoiceTools({ getClient, partyManager, guildIds: [guildId], userId }),
      ...createScheduleTools({ broker, schedules, allowedGuildIds: [guildId],
        canUseChannel, lobbyId: partyManager.config.partyLobbyChannelId,
        shareTvBase: env.SHARETV_BASE, shareTvApiKey: env.SHARETV_API_KEY,
        shareTvCatalogPath: env.SHARETV_MCP_CATALOG_PATH })
    ])]
  });
}

module.exports = { configureBotMcp };
