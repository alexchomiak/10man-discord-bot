'use strict';
const { randomUUID } = require('node:crypto');

// Only the MCP process can initiate a request. The launcher relays it to
// the dedicated client so no other process needs the Discord bot token.
function routeDotMessage(states, sender, packet) {
  if (!packet || typeof packet.id !== 'string') return;
  const destination = sender === 'admin' && packet.type === 'dot:send' ? 'dot'
    : sender === 'dot' && packet.type === 'dot:result' ? 'admin' : null;
  if (!destination) return;
  const child = states.find(s => s.spec.messageRole === destination)?.child;
  if (child?.connected) child.send(packet, () => {});
}

function createDotSender(ipc = process) {
  const { PartyError } = require('./partyManager');
  const pending = new Map();
  ipc.on('message', packet => {
    if (packet?.type === 'dot:result') pending.get(packet.id)?.(packet.messageId);
  });
  return data => new Promise((resolve, reject) => {
    if (!ipc.connected) return reject(new PartyError('Bubbles is unavailable.'));
    const id = randomUUID();
    const finish = messageId => {
      clearTimeout(timer);
      pending.delete(id);
      if (messageId) resolve({ messageId, channelId: data.channelId });
      else reject(new PartyError('Bubbles could not confirm delivery. Check the channel, reply ID and bot permissions before retrying.'));
    };
    const timer = setTimeout(finish, 15000);
    pending.set(id, finish);
    ipc.send({ type: 'dot:send', id, data }, error => { if (error) finish(); });
  });
}

module.exports = { createDotSender, routeDotMessage };
