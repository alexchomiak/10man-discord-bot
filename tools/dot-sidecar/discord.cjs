'use strict';
// Optional client. Run with the main project's dependencies, outside the browser.
const { Client, GatewayIntentBits } = require('discord.js');
const { joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioResource,
  createAudioPlayer, StreamType } = require('@discordjs/voice');
const Opus = require('opusscript');
const WebSocket = require('ws');
const { PassThrough } = require('node:stream');
const { DOT_OWNER_ID: owner, DOT_GUILD_ID: guildId, DOT_BOT_TOKEN: token,
  DOT_API_KEY: key, DOT_URL: base = 'http://127.0.0.1:8787' } = process.env;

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

async function main() {
  if (!token || !key || ![owner, guildId].every(id => /^\d{17,20}$/.test(id))) throw Error('Missing Dot configuration.');
  const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const headers = { Authorization: 'Bearer ' + key };
  async function call(action) {
    const response = await fetch(new URL('/api/' + action, base), {
      method: 'POST', headers, signal: AbortSignal.timeout(25000), redirect: 'error'
    });
    if (!response.ok) throw Error('Dot control failed.');
    return response.json();
  }
  let session;
  async function leave() {
    const s = session;
    if (!s || s.closing) return;
    s.closing = true;
    s.cleanup?.();
    s.ws?.terminate();
    if (s.connection.state.status !== VoiceConnectionStatus.Destroyed) s.connection.destroy();
    try {
      if (s.start) {
        await s.start.catch(() => {});
        await call('end');
      }
    } catch { console.warn('Check browser for an open Dot call.'); }
    finally { session = null; }
  }
  bot.once('clientReady', async () => {
    const guild = bot.guilds.cache.get(guildId);
    if (!guild) throw Error('Dedicated bot is missing from DOT_GUILD_ID.');
    // Guild-scoped commands on the dedicated application only.
    for (const name of ['bubbles-join','bubbles-leave']) {
      await guild.commands.create({ name, description: name === 'bubbles-join' ? 'Call Dot in my voice channel' : 'End the Dot call' });
    }
    console.log('Dot voice client ready.');
  });
  bot.on('voiceStateUpdate', (_, now) => {
    if (!session || now.guild.id !== guildId || ![owner, bot.user.id].includes(now.id)) return;
    if (now.channelId !== session.channel) void leave();
  });
  bot.on('interactionCreate', async interaction => {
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
    const connection = joinVoiceChannel({ guildId, channelId: channel, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false });
    const s = session = { connection, channel };
    const stop = () => { if (session === s) void leave(); };
    connection.on('error', stop);
    connection.once(VoiceConnectionStatus.Disconnected, stop);
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20000);
      if (s.closing || guild.voiceStates.cache.get(owner)?.channelId !== channel) throw Error();
      s.start = call('start');
      await s.start;
      if (s.closing) throw Error();
      const url = new URL('/api/audio', base);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = s.ws = new WebSocket(url, { headers, handshakeTimeout: 10000, maxPayload: 4096 });
      ws.on('error', stop);
      ws.once('close', stop);
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('close', reject);
      });
      if (s.closing) throw Error();
      s.cleanup = relay(connection, ws, owner, stop);
      await interaction.editReply('Connected. Only your Discord audio is relayed. Everyone here can hear replies.');
    } catch {
      if (session === s) await leave();
      await interaction.editReply('Could not connect. Check Dot in the private browser.');
    }
  });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, async () => {
    await leave();
    await bot.destroy();
  });
  await bot.login(token);
}

module.exports = { relay };
if (require.main === module) main().catch(() => { console.error('Check dedicated bot configuration.'); process.exitCode = 1; });
