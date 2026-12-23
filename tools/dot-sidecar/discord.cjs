'use strict';
// Optional client. Run with the main project's dependencies, outside the browser.
const { Client, GatewayIntentBits, PermissionFlagsBits: P } = require('discord.js');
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

class DotStartupError extends Error {}

function startupMessage(error, stage) {
  // Never log raw SDK errors or URL parse errors, which can contain credentials.
  if (error instanceof DotStartupError) return error.message;
  if (stage === 'login' && (error?.code === 'TokenInvalid' || error?.status === 401)) {
    return 'Discord rejected DOT_BOT_TOKEN. Use the dedicated application bot token.';
  }
  const code = error?.cause?.code ?? error?.code;
  const safe = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
    'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED'].includes(code);
  const status = Number.isInteger(error?.status) ? ' HTTP ' + error.status : '';
  return 'Dot Discord ' + stage + ' failed.' + (safe ? ' Network error ' + code : status);
}

function configure(env) {
  const { DOT_OWNER_ID: owner, DOT_GUILD_ID: guildId, DOT_BOT_TOKEN: token,
    DOT_API_KEY: key, DOT_URL = 'http://127.0.0.1:8787', DOT_DISCORD_USER_ID: botId } = env;
  if (!token?.trim()) throw new DotStartupError('DOT_BOT_TOKEN is missing.');
  if (!/^[!-~]{32,}$/.test(key || '')) {
    throw new DotStartupError('DOT_API_KEY must contain at least 32 printable ASCII characters without spaces.');
  }
  for (const [name, id] of Object.entries({ DOT_OWNER_ID: owner, DOT_GUILD_ID: guildId })) {
    if (!/^\d{17,20}$/.test(id)) throw new DotStartupError(name + ' must be a 17–20 digit Discord ID.');
  }
  const url = URL.canParse(DOT_URL) ? new URL(DOT_URL) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new DotStartupError('DOT_URL must be an HTTP(S) origin, e.g. http://Drafty-Sidecar:8787');
  }
  return { owner, guildId, token, key, base: url.origin, botId };
}

async function connect(bot, { owner, guildId, key, base, botId }, join = joinVoiceChannel) {
  if (botId && botId !== bot.user.id) throw new DotStartupError('DOT_DISCORD_USER_ID mismatch.');
  const target = bot.guilds.cache.get(guildId);
  if (!target) throw new DotStartupError('Dedicated bot is missing from DOT_GUILD_ID.');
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

function chatFailure(status, code) {
  if (status === 401 || status === 403) return 'The Dot sidecar rejected authentication.';
  if (status === 404) return 'The Dot sidecar chat endpoint is missing. Check the image version.';
  const errors = {
    desktop: 'Close the remote Dot desktop before asking me here.',
    busy: 'Dot is busy. Try again shortly.',
    call: 'End the Dot call before using chat.',
    page: 'I couldn’t recognize the open Dot page.',
    editor: 'I couldn’t identify a single message editor on the Dot page.',
    draft: 'The Dot editor has an unsent draft. I left it untouched.',
    focus: 'I couldn’t focus the Dot editor.',
    mismatch: 'The pasted question didn’t match. I left the draft unsent.',
    paste: 'The question didn’t reach the Dot editor.',
    send: 'I couldn’t identify an enabled Send button. Check the Dot draft.',
    unconfirmed: 'I clicked Send but couldn’t confirm delivery. Check Dot before retrying.',
    timeout: 'Dot timed out. Check the conversation before retrying.'
  };
  return Object.hasOwn(errors, code) ? errors[code] : 'Dot could not confirm submission. Check the sidecar logs.';
}

function attachChat(bot, { owner, guildId, key, base }, ipc = process, post = fetch) {
  const pending = new Map();
  let busy = false;
  const silent = { parse: [], repliedUser: false };
  const mention = new RegExp(`<@!?${bot.user.id}>`);
  const canPost = (channel, member, embeds = false) => {
    const required = [P.ViewChannel, channel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages];
    if (embeds) required.push(P.EmbedLinks);
    return channel.permissionsFor(member)?.has(required);
  };
  async function receive(message) {
    if (message.guildId !== guildId || message.author.id !== owner || message.author.bot ||
        message.webhookId || !message.mentions.users.has(bot.user.id) || !mention.test(message.content) ||
        !canPost(message.channel, message.guild.members.me)) return;
    const question = message.content.replace(mention, '').trim().replace(/\s+/g, ' ');
    if (!question) return;
    const notify = content => message.reply({ content, allowedMentions: silent });
    if (busy) return notify('I’m still submitting your previous question. Try again shortly.');
    busy = true;
    const prompt = question + ' [Public Discord reply. Use discord-control command send-message with guildId ' +
      guildId + ', channelId ' + message.channelId + ', replyToMessageId ' + message.id +
      ' and content. Keep private context out of your answer.] !!IMPORTANT: Send response with send-message MCP!!';
    const timer = setTimeout(() => pending.delete(message.id), 300000);
    timer.unref();
    pending.set(message.id, { channelId: message.channelId, timer });
    let failure = 'I couldn’t reach the Dot sidecar. Check the connection before retrying.';
    try {
      void message.channel.sendTyping().catch(() => {});
      const response = await post(new URL('/api/chat', base), {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'text/plain;charset=UTF-8' },
        body: prompt, signal: AbortSignal.timeout(23000), redirect: 'error'
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.submitted !== true) {
        failure = chatFailure(response.status, body?.error);
        throw Error();
      }
    } catch {
      clearTimeout(timer);
      if (pending.delete(message.id)) await notify(failure);
    } finally { busy = false; }
  }
  async function send({ guildId: server, userId, channelId, replyToMessageId, payload }) {
    const guild = bot.guilds.cache.get(server);
    if (!guild?.available || userId !== owner) throw Error();
    const channel = await guild.channels.fetch(channelId);
    const actor = await guild.members.fetch({ user: owner, force: true });
    const me = await guild.members.fetchMe({ force: true });
    if (channel?.guildId !== server || typeof channel.send !== 'function' ||
        ![actor, me].every(member => canPost(channel, member, payload.embeds?.length))) throw Error();
    const options = { ...payload, allowedMentions: silent };
    if (replyToMessageId) {
      const request = pending.get(replyToMessageId);
      if (server !== guildId || request?.channelId !== channelId) throw Error();
      clearTimeout(request.timer);
      pending.delete(replyToMessageId);
      options.reply = { messageReference: replyToMessageId, failIfNotExists: true };
    }
    return (await channel.send(options)).id;
  }
  bot.on('messageCreate', message => {
    receive(message).catch(() => console.warn('Dot mention handling failed.'));
  });
  ipc.on('message', packet => {
    if (packet?.type !== 'dot:send') return;
    const result = messageId => {
      if (ipc.connected) ipc.send({ type: 'dot:result', id: packet.id, messageId }, () => {});
    };
    send(packet.data).then(result, () => result(null));
  });
}

async function main() {
  require('../../src/processHeartbeat');
  const config = configure(process.env);
  const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages] });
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
      attachChat(bot, config);
      console.log('Dot voice client ready.');
    }).catch(error => {
      console.error(startupMessage(error, 'command registration'));
      process.exit(1);
    });
  });
  await bot.login(config.token);
}

module.exports = { relay, configure, connect, startupMessage, attachChat, chatFailure };
if (require.main === module) main().catch(error => {
  console.error(startupMessage(error, 'login'));
  process.exit(1);
});
