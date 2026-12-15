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
  return {
    name: 'discord-control',
    description: `Control Discord parties, voice and streaming. Supply command and arguments. Required fields are unbracketed. ${usage}. guildId defaults to the configured server where optional. private and enabled are booleans; names, sources and userIds are arrays of strings. Times use ISO timestamps with timezone. schedule-stream sources are ShareTV links. queue source accepts the same URLs/playlists as the web player, including YouTube, Twitch, ShareTV and Jellyfin. sharetv-catalog returns programmeId/channelId and times for selection, without creating links. sharetv-create-link requires programmeId or channelId plus startsAt/endsAt Unix-second strings. Read commands are list, list-stream-workers, list-stream-schedules, sharetv-schedule-hint and sharetv-catalog.`,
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
}

module.exports = { createControlTool };
