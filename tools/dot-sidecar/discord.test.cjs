const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const Opus = require('opusscript');
const { relay } = require('./discord.cjs');

test('subscribes only to owner and converts both audio directions', async () => {
  const input = new PassThrough({ objectMode:true });
  const ws = new EventEmitter();
  const sent = [], subscribed = [];
  Object.assign(ws,{ readyState:1, bufferedAmount:0, send: packet => sent.push(packet) });
  let player;
  const conn = { receiver:{subscribe: id => {subscribed.push(id); return input;}}, subscribe: p => {player=p;} };
  const close = relay(conn, ws, 'owner', () => assert.fail('relay stopped'));
  const opus = new Opus(48000,2,Opus.Application.VOIP);
  try {
    input.write(opus.encode(Buffer.alloc(3840),960));
    assert.deepEqual(subscribed,['owner']);
    assert.equal(sent[0].length,1920);
    ws.emit('message',Buffer.alloc(1920),true);
    const stream = player.state.resource.playStream;
    const packet = stream.read();
    assert.equal(opus.decode(packet).length,3840);
  } finally {close();opus.delete();}
});
