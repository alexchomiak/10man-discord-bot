'use strict';

const { createBotMcp, createOAuthIntrospectionAuthenticator } = require('./botMcp');
const { createVoiceTools } = require('./botMcpVoice');
const { createScheduleTools } = require('./botMcpSchedules');
const { PermissionFlagsBits } = require('discord.js');

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a clean HTTPS URL.');
  }
  return url;
}

function configureBotMcp({ env = process.env, getClient, partyManager, broker, schedules }) {
  if (env.MCP_ENABLED !== 'true') return null;
  const guildId = env.MCP_DISCORD_GUILD_ID;
  const userId = env.MCP_DISCORD_USER_ID;
  if (![guildId, userId].every(id => /^\d{17,20}$/.test(id || ''))) throw new Error('Discord server and operator IDs are required.');
  const resourceUrl = httpsUrl(env.MCP_RESOURCE_URL);
  if (resourceUrl.pathname !== '/mcp') throw new Error('The resource URL must have the /mcp path.');
  httpsUrl(env.MCP_OAUTH_ISSUER);
  httpsUrl(env.MCP_OAUTH_INTROSPECTION_URL);
  const scope = env.MCP_OAUTH_SCOPE || 'bot:control';
  if (!/^[A-Za-z0-9:._-]+$/.test(scope)) throw new Error('Invalid OAuth scope.');
  const authenticate = createOAuthIntrospectionAuthenticator({
    resource: resourceUrl.href, introspectionUrl: env.MCP_OAUTH_INTROSPECTION_URL,
    issuer: env.MCP_OAUTH_ISSUER,
    clientId: env.MCP_OAUTH_CLIENT_ID, clientSecret: env.MCP_OAUTH_CLIENT_SECRET,
    subject: env.MCP_OAUTH_SUBJECT, scope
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
    tools: [
      ...createVoiceTools({ getClient, partyManager, guildIds: [guildId], userId }),
      ...createScheduleTools({ broker, schedules, allowedGuildIds: [guildId],
        canUseChannel, lobbyId: partyManager.config.partyLobbyChannelId,
        shareTvBase: env.SHARETV_BASE, shareTvApiKey: env.SHARETV_API_KEY,
        shareTvCatalogPath: env.SHARETV_MCP_CATALOG_PATH })
    ]
  });
}

module.exports = { configureBotMcp };
