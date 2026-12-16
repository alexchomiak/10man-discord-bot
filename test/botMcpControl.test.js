'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createControlTool } = require('../src/botMcpControl');
test('single Discord control routes commands and enforces each operation schema', async () => {
  const calls = [];
  const tool = createControlTool([
    { name: 'voice-list', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async args => { calls.push(args); return 'listed'; } },
    { name: 'bot-command', inputSchema: { type: 'object', properties: {
      command: { type: 'string', enum: ['party-create'] }, name: { type: 'string', minLength: 1 }, private: { type: 'boolean' }
    }, required: ['command', 'name'], additionalProperties: false },
    handler: async args => { calls.push(args); return 'created'; } }
  ]);
  assert.equal(tool.name, 'discord-control');
  assert.deepEqual(tool.inputSchema.properties.command.enum, ['list', 'party-create']);
  assert.equal(await tool.handler({ command: 'list' }), 'listed');
  assert.equal(await tool.handler({ command: 'party-create', arguments: { name: 'Night', private: true } }), 'created');
  assert.deepEqual(calls[1], { name: 'Night', private: true, command: 'party-create' });
  for (const args of [{}, { name: 'Night', private: 'true' }, { name: 'Night', command: 'arbitrary' }]) {
    await assert.rejects(tool.handler({ command: 'party-create', arguments: args }), /Invalid arguments/);
  }
  await assert.rejects(tool.handler({ command: 'unknown' }), /Unknown/);
  assert.equal(calls.length, 2);
});

test('Discord control validates bounded numeric admin fields', async () => {
  const tool = createControlTool([{
    name: 'create-role',
    inputSchema: { type: 'object', properties: { color: { type: 'integer', minimum: 0, maximum: 16777215 } } },
    handler: args => args.color
  }]);
  assert.equal(await tool.handler({ command: 'create-role', arguments: { color: 16777215 } }), 16777215);
  for (const color of [-1, 16777216, 1.5, '255']) {
    await assert.rejects(tool.handler({ command: 'create-role', arguments: { color } }), /Invalid arguments/);
  }
});
