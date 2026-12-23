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

const { connect, configure } = require('./discord.cjs');
const { processSpecs } = require('../../src/processSupervisor');
const { setTimeout: wait } = require('node:timers/promises');
const env = {
  DOT_ENABLED: 'true', DOT_OWNER_ID: '111111111111111111', DOT_GUILD_ID: '222222222222222222',
  DOT_BOT_TOKEN: 'dedicated', DOT_API_KEY: 'k'.repeat(32), DISCORD_TOKEN: 'primary', SELF_BOT_TOKEN: 'worker'
};

test('Dot is opt-in, independent of workers and uses isolated credentials', () => {
  const [primary, worker, dot] = processSpecs(env);
  assert.equal(dot.inheritEnv, false);
  assert.equal(dot.script, require.resolve('./discord.cjs'));
  assert.equal(dot.env.DISCORD_TOKEN, undefined);
  assert.equal(dot.env.SELF_BOT_TOKEN, undefined);
  assert.equal(dot.env.DOT_BOT_TOKEN, 'dedicated');
  for (const spec of [primary, worker]) {
    assert.equal(({ ...env, ...spec.env }).DOT_API_KEY, undefined);
    assert.equal(({ ...env, ...spec.env }).DOT_BOT_TOKEN, undefined);
  }
  assert.equal(processSpecs({ ...env, MODE: 'streambot' }).length, 1);
  assert.equal(processSpecs({ ...env, MODE: 'bot' }).length, 2);
  for (const change of [{ DOT_ENABLED: 'false' }, { DOT_BOT_TOKEN: 'primary' }, { DOT_BOT_TOKEN: 'worker' }]) {
    assert.equal(processSpecs({ ...env, ...change }).length, 2);
  }
  for (const change of [{ DOT_OWNER_ID: '' }, { DOT_API_KEY: 'short' }, { DOT_URL: 'http://user@host' }]) {
    assert.throws(() => configure({ ...env, ...change }));
  }
});

async function fixture(config) {
  const { owner, guildId } = config;
  const names = [];
  const guild = { id: guildId, voiceStates: { cache: new Map() }, commands: { create: c => names.push(c.name) } };
  const bot = Object.assign(new EventEmitter(), { user: { id: 'bot' }, guilds: { cache: new Map([[guildId, guild]]) } });
  const calls = [];
  const leave = await connect(bot, config, opts => {
    assert.equal(opts.channelId, 'channel');
    assert.equal(opts.selfDeaf, false);
    const input = new PassThrough({ objectMode: true });
    const call = Object.assign(new EventEmitter(), {
      input, state: { status: 'ready' },
      receiver: { subscribe(id) { assert.equal(id, owner); return input; } },
      subscribe(player) { this.player = player; },
      destroy() { this.state.status = 'destroyed'; }
    });
    calls.push(call);
    return call;
  });
  assert.deepEqual(names, ['bubbles-join', 'bubbles-leave']);
  function command(commandName, id = owner) {
    return new Promise(resolve => bot.emit('interactionCreate', {
      guildId, guild, user: { id }, commandName, isChatInputCommand: () => true,
      reply: data => resolve(data.content), deferReply() {}, editReply: resolve
    }));
  }
  return { bot, guild, calls, command, leave };
}

test('other users and owner outside voice cannot start a call', async () => {
  const f = await fixture(configure(env));
  assert.equal(await f.command('bubbles-join', 'stranger'), 'Owner only.');
  assert.equal(await f.command('bubbles-leave', 'stranger'), 'Owner only.');
  assert.match(await f.command('bubbles-join'), /Join a voice/);
  assert.equal(f.calls.length, 0);
});

test('Discord adapter through disposable Chromium and PulseAudio', {
  skip: !process.env.DOT_FIXTURE_PORT, timeout: 60000
}, async t => {
  const config = configure({ ...env, DOT_API_KEY: process.env.DOT_FIXTURE_KEY,
    DOT_URL: 'http://127.0.0.1:' + Number(process.env.DOT_FIXTURE_PORT) });
  const f = await fixture(config);
  t.after(f.leave);
  const headers = { Authorization: 'Bearer ' + config.key };
  const status = async () => (await fetch(config.base + '/api/status', { headers })).json();
  f.guild.voiceStates.cache.set(config.owner, { channelId: 'channel' });
  for (const reason of ['command', 'owner', 'kick', 'browser']) {
    assert.match(await f.command('bubbles-join'), /^Connected/);
    const call = f.calls.at(-1);
    assert.equal((await status()).relay, true);
    assert.match(await f.command('bubbles-join'), /end the current/);
    await fetch(config.base + '/api/end', { method: 'POST', headers: { ...headers, 'X-Dot-Relay': 'stale' } });
    assert.equal((await status()).state, 'active');
    if (reason === 'browser') {
      const opus = new Opus(48000, 1, Opus.Application.VOIP);
      const pcm = Buffer.alloc(1920);
      for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin(i * Math.PI / 60)), i * 2);
      let heard = false;
      const stream = call.player.state.resource.playStream;
      const listen = packet => {
        const samples = opus.decode(packet);
        let crossings = 0, peak = 0;
        for (let i = 2; i < samples.length; i += 2) {
          if (samples.readInt16LE(i - 2) <= 0 && samples.readInt16LE(i) > 0) crossings++;
          peak = Math.max(peak, samples.readInt16LE(i));
        }
        if (Math.abs(crossings - 8) <= 1 && peak > 2000) heard = true;
      };
      stream.on('data', listen);
      try {
        for (let i = 0; i < 170 && !heard; i++) {
          call.input.write(Buffer.from(opus.encode(pcm, 960)));
          await wait(20);
        }
        assert.ok(heard, '400 Hz owner audio returned via Chromium and both Opus conversions');
      } finally {
        stream.off('data', listen);
        opus.delete();
      }
    }
    if (reason === 'command') await f.command('bubbles-leave');
    else if (reason !== 'browser') f.bot.emit('voiceStateUpdate', null, {
      guild: f.guild, id: reason === 'owner' ? config.owner : f.bot.user.id, channelId: null
    });
    // The fixture's button reverts to idle automatically, simulating Dot hanging up.
    for (let n = 0; n < 120 && call.state.status !== 'destroyed'; n++) await wait(100);
    assert.equal(call.state.status, 'destroyed', reason);
    await f.leave();
    assert.deepEqual(await status(), { state: 'idle', owned: false, relay: false });
  }
});
