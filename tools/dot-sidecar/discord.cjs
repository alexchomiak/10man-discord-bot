'use strict';
// Optional client. Run with the main project's dependencies, outside the browser.
const { Client, GatewayIntentBits } = require('discord.js');
const { joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioResource,
  createAudioPlayer, StreamType } = require('@discordjs/voice');
const Opus = require('opusscript');
const WebSocket = require('ws');
const { PassThrough } = require('node:stream');
function relay(connection, socket, ownerId, stop) {
  const decoder = new Opus(48000, 1, Opus.Application.VOIP);
  const encoder = new Opus(48000, 1, Opus.Application.VOIP);
  const mic = connection.receiver.subscribe(ownerId);
  const output = new PassThrough({ objectMode: true, highWaterMark: 5 });
  const player = createAudioPlayer();
  let pending = Buffer.alloc(0);
  let closed = false;
  mic.on('data', packet => {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    try {
      pending = Buffer.concat([pending, decoder.decode(packet)]);
      while (pending.length >= 1920) {
        if (socket.bufferedAmount < 9600) socket.send(pending.subarray(0, 1920));
        pending = pending.subarray(1920);
      }
    } catch { stop(); }
  });
  socket.on('message', (frame, binary) => {
    if (closed) return;
    if (!binary || frame.length !== 1920) return stop();
    try {
      if (!output.writableNeedDrain) output.write(Buffer.from(encoder.encode(frame, 960)));
    } catch { stop(); }
  });
  mic.on('error', stop);
  mic.once('end', stop);
  player.on('error', stop);
  connection.subscribe(player);
  player.play(createAudioResource(output, { inputType: StreamType.Opus }));
  return () => {
    if (closed) return;
    closed = true;
    mic.destroy();
    player.stop(true);
    output.destroy();
    decoder.delete();
    encoder.delete();
  };
}

function configure(env) {
  const { DOT_OWNER_ID: owner, DOT_GUILD_ID: guildId, DOT_BOT_TOKEN: token,
    DOT_API_KEY: key, DOT_URL = 'http://127.0.0.1:8787', DOT_DISCORD_USER_ID: botId } = env;
  if (!token || !/^[!-~]{32,}$/.test(key || '') ||
      ![owner, guildId].every(id => /^\d{17,20}$/.test(id))) throw Error('Missing Dot configuration.');
  const url = new URL(DOT_URL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw Error('Invalid DOT_URL.');
  return { owner, guildId, token, key, base: url.origin, botId };
}

async function connect(bot, { owner, guildId, key, base, botId }, join = joinVoiceChannel) {
  if (botId && botId !== bot.user.id) throw Error('DOT_DISCORD_USER_ID mismatch.');
  const target = bot.guilds.cache.get(guildId);
  if (!target) throw Error('Dedicated bot is missing from DOT_GUILD_ID.');
  for (const name of ['bubbles-join', 'bubbles-leave']) {
    await target.commands.create({ name, description: name === 'bubbles-join' ? 'Call Dot in my voice channel' : 'End the Dot call' });
  }
  const headers = { Authorization: 'Bearer ' + key };
  async function call(action, id) {
    const response = await fetch(new URL('/api/' + action, base), {
      method: 'POST', headers: { ...headers, 'X-Dot-Relay': id }, signal: AbortSignal.timeout(25000), redirect: 'error'
    });
    if (!response.ok) throw Error('Dot control failed.');
    return response.json();
  }
  let session;
  async function close(s) {
    clearInterval(s.watchdog);
    s.cleanup?.();
    s.ws?.terminate();
    if (s.connection.state.status !== VoiceConnectionStatus.Destroyed) s.connection.destroy();
    if (s.start) {
      await s.start.catch(() => {});
      try { await call('end', s.id); }
      catch { console.warn('Check browser for an open Dot call.'); }
    }
  }
  function leave() {
    const s = session;
    if (!s) return;
    // Closing the connection can synchronously trigger another stop event.
    s.closing ??= Promise.resolve().then(() => close(s)).finally(() => { session = null; });
    return s.closing;
  }
  bot.on('shardDisconnect', () => { void leave(); });
  bot.on('voiceStateUpdate', (_, now) => {
    if (!session || now.guild.id !== guildId || ![owner, bot.user.id].includes(now.id)) return;
    if (now.channelId !== session.channel) void leave();
  });
  async function handle(interaction) {
    if (!interaction.isChatInputCommand() || interaction.guildId !== guildId ||
        !['bubbles-join','bubbles-leave'].includes(interaction.commandName)) return;
    if (interaction.user.id !== owner) return interaction.reply({ flags: 64, content: 'Owner only.' });
    await interaction.deferReply({ flags: 64 });
    if (interaction.commandName === 'bubbles-leave') {
      await leave();
      return interaction.editReply('Disconnected from voice.');
    }
    const guild = interaction.guild;
    const channel = guild.voiceStates.cache.get(owner)?.channelId;
    if (session || !channel) return interaction.editReply('Join a voice channel first or end the current session.');
    const connection = join({ guildId, channelId: channel, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false });
    const s = session = { connection, channel, id: require('node:crypto').randomUUID() };
    const stop = () => { if (session === s) void leave(); };
    connection.on('error', stop);
    connection.once(VoiceConnectionStatus.Disconnected, stop);
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20000);
      if (s.closing || guild.voiceStates.cache.get(owner)?.channelId !== channel) throw Error();
      s.start = call('start', s.id);
      if ((await s.start).state !== 'active') throw Error();
      if (s.closing) throw Error();
      const url = new URL('/api/audio', base);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = s.ws = new WebSocket(url, { headers: { ...headers, 'X-Dot-Relay': s.id }, handshakeTimeout: 10000, maxPayload: 4096 });
      ws.on('error', stop);
      ws.once('close', stop);
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('close', reject);
      });
      if (s.closing) throw Error();
      let lastFrame = Date.now();
      ws.on('message', () => { lastFrame = Date.now(); });
      s.watchdog = setInterval(() => {
        if (Date.now() - lastFrame > 10000) stop();
      }, 2000);
      s.cleanup = relay(connection, ws, owner, stop);
      await interaction.editReply('Connected. Only your Discord audio is relayed. Everyone here can hear replies.');
    } catch {
      if (session === s) await leave();
      await interaction.editReply('Could not connect. Check Dot in the private browser.');
    }
  }
  bot.on('interactionCreate', interaction => {
    handle(interaction).catch(async () => {
      console.warn('Dot command failed. Check Discord permissions and connectivity.');
      if (interaction.deferred) await interaction.editReply('Dot command failed.').catch(() => {});
    });
  });
  return leave;
}

async function main() {
  require('../../src/processHeartbeat');
  const config = configure(process.env);
  const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  let leave;
  for (const signal of ['SIGINT','SIGTERM','disconnect']) process.once(signal, async () => {
    await leave?.();
    await bot.destroy();
    process.exit(0);
  });
  bot.on('error', () => console.warn('Dot Discord client error.'));
  bot.once('clientReady', () => {
    connect(bot, config).then(stop => {
      leave = stop;
      console.log('Dot voice client ready.');
    }).catch(() => {
      console.error('Check Dot guild membership, bot ID and application commands.');
      process.exit(1);
    });
  });
  await bot.login(config.token);
}

module.exports = { relay, configure, connect };
if (require.main === module) main().catch(() => {
  console.error('Check Dot bot token, owner, guild, API key and URL.');
  process.exit(1);
});
