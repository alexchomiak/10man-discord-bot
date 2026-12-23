'use strict';

const { matchesSchema } = require('./botMcp');
const { PartyError } = require('./partyManager');

const commands = {
  'voice-list': 'list',
  'voice-move': 'move',
  'bot-command': 'party-create',
  'stream-workers': 'list-stream-workers',
  'stream-schedules': 'list-stream-schedules'
};

function createControlTool(operations) {
  const registry = new Map(operations.map(operation => {
    const command = commands[operation.name] || operation.name;
    const schema = structuredClone(operation.inputSchema);
    if (operation.name === 'bot-command') {
      delete schema.properties.command;
      schema.required = schema.required.filter(key => key !== 'command');
    }
    return [command, { operation, schema }];
  }));
  const usage = [...registry].map(([command, { schema }]) => {
    const fields = Object.keys(schema.properties).map(key =>
      schema.required?.includes(key) ? key : `[${key}]`);
    return `${command}(${fields.join(',')})`;
  }).join('; ');
  const tool = {
    name: 'discord-control',
    description: `Control Discord server administration, parties, voice, and streaming. Supply command and arguments. Required fields are unbracketed. ${usage}.${registry.has('leave') ? ' Use leave without arguments only to disconnect Dot. Use stop for stream workers.' : ''} For "join me", send join with workerId alone. To join a person, supply their exact Discord targetUserId. For a named destination, use list-stream-workers for that worker, then supply guildId and channelId to join. Set refresh true to refresh discovery. When guildId is optional, admin, party, and member commands default to the home server. Use list-channels and list-roles to find IDs. search-members searches username or server nickname prefixes across the whole guild (limit is an integer from 1 to 100, default 20). Use exact userId for member actions. disconnect-member removes one user from voice, optionally guarded by sourceChannelId. move-role requires exactly one of aboveRoleId or belowRoleId and verifies the resulting order. create-channel type is text, voice, or category. Role permissions are an array of Discord permission names. color and userLimit are integers. send-message posts via ${registry.get('send-message')?.schema.properties.replyToMessageId ? 'Bubbles (include replyToMessageId for Discord mention replies)' : 'the primary bot'} with content and/or embeds (1–10 Discord embed objects, integer color, ISO timestamp, icon_url). To rename the primary bot, omit workerId from set-bot-nickname. An empty nickname resets it. party-create leaves the operator in place unless moveCreator is true. private, moveCreator and enabled are booleans. names, sources, userIds and ids are arrays of strings. play and queue take either source or sources (ordered, up to 10), using the web player's supported URLs and playlists. queue-reorder needs all waiting ids from queue-list; queue-remove needs the selected ids. jellyfin-search takes one of query, seriesId, or seasonId. queue-jellyfin takes itemId or an exact title with seasonNumber as a decimal string for TV, and uses the joined worker’s channel when omitted. Schedule times use ISO timestamps with timezone and schedule-stream sources are ShareTV links. sharetv-catalog returns programmeId/channelId and times. sharetv-create-link takes programmeId or channelId plus startsAt/endsAt Unix-second strings.`,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: [...registry.keys()] },
        arguments: { type: 'object', description: 'Parameters for the selected command. Omit for commands without required parameters.' }
      },
      required: ['command'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async handler({ command, arguments: args = {} }, principal) {
      const entry = registry.get(command);
      if (!entry) throw new PartyError('Unknown control command.');
      if (!matchesSchema(args, entry.schema)) {
        throw new PartyError(`Invalid arguments for ${command}. Required fields: ${(entry.schema.required || []).join(', ') || 'none'}.`);
      }
      return entry.operation.handler(entry.operation.name === 'bot-command'
        ? { ...args, command: 'party-create' } : args, principal);
    }
  };
  Object.defineProperty(tool, 'commands', { value: [...registry].map(([command, { schema }]) => ({ command, arguments: schema })) });
  return tool;
}

module.exports = { createControlTool };
