'use strict';

const { createHash } = require('node:crypto');
const { workerDashboardUrl } = require('./streambot/fillerArtwork');
const {
  StringSelectMenuBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType,
  ContainerBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits: P,
  TextDisplayBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown
} = require('discord.js');
const { presenceText } = require('./streambot/presenceMetadata');
const { artworkScope } = require('./presenceArtwork');

const roomPrefix = botId => 'Stream controls • ' + botId + ' • ';
const PREFIX = 'deck';
const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
const clean = (value, max = 90) => {
  const text = presenceText(value).replace(/@/g, '＠');
  return escapeMarkdown(text.length > max ? text.slice(0, max - 1) + '…' : text);
};
const title = item => clean(item?.presenceTitle) || clean(item?.contentTitle) || clean(item?.title) || 'Untitled';
const queueOf = status => (status?.queue || []).filter(item => !item.isFiller);
const time = value => {
  const s = Math.max(0, Math.floor(value || 0));
  const pad = n => String(n).padStart(2, '0');
  return [s >= 3600 ? Math.floor(s / 3600) : null, pad(Math.floor(s / 60) % 60), pad(s % 60)].filter(n => n !== null).join(':');
};
const button = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
const row = (...controls) => new ActionRowBuilder().addComponents(...controls);
const sources = { youtube: 'YouTube', jellyfin: 'Jellyfin', sharetv: 'ShareTV', twitch: 'Twitch' };

// Legacy thread mode still requires one explicit audience role.
function audience(channel, clientId, roleId, type = ChannelType.GuildText) {
  if (channel?.type !== type) return null;
  const rules = channel.permissionOverwrites.cache;
  if (!rules.get(channel.guildId)?.deny.has(P.ViewChannel, false)) return null;
  const grants = [...rules.values()].filter(o => o.allow.has(P.ViewChannel, false) && o.id !== clientId);
  if (grants.length !== 1 || grants[0].type !== 0 || (roleId && grants[0].id !== roleId)) return null;
  return grants[0].id;
}

// Discord controls visibility through the category and any child overrides.
function validWorkerRoom(room, categoryId) {
  return room?.type === ChannelType.GuildText && room.parentId === categoryId;
}

function card(workerId, worker, guildId, artwork, webUrl) {
  const elsewhere = worker?.status && worker.status.guildId !== guildId;
  const status = elsewhere ? null : worker?.status;
  const channel = status?.channelId || '0';
  const id = action => [PREFIX, workerId, channel, action].join('|');
  const busy = !worker || elsewhere || !!(status && !status.alive);
  const current = status?.current;
  const playing = !!current && !current.isFiller;
  const music = worker?.musicMode === true;
  const queue = queueOf(status);
  const profile = worker?.profile;
  const name = clean(elsewhere ? profile?.username : profile?.displayName, 50) || clean(workerId);
  const state = !worker ? 'OFFLINE' : elsewhere ? 'IN ANOTHER SERVER' : !status ? 'AVAILABLE'
    : !status.alive ? 'RECONNECTING' : status.paused ? 'PAUSED' : !playing ? 'READY' : status.isLive ? 'LIVE' : 'PLAYING';
  const accent = busy ? 0x667085 : status?.paused ? 0xffbd54 : music ? 0xb393ff : playing ? 0xc8ff56 : 0x58baff;
  const panel = new ContainerBuilder().setAccentColor(accent);
  const heading = `-# WORKER  ${workerId.toUpperCase()}   •   ${state}\n## ${name}\n${music ? '♫  Music' : '▶  Video'}${status ? '   ·   <#' + channel + '>' : ''}`;
  const section = (text, url) => {
    if (url) panel.addSectionComponents(s => s.addTextDisplayComponents(t => t.setContent(text))
      .setThumbnailAccessory(t => t.setURL(url)));
    else panel.addTextDisplayComponents(t => t.setContent(text));
  };
  section(heading, profile?.avatarUrl);
  if (!busy) {
    panel.addSeparatorComponents(s => s);
    if (playing) {
      const source = sources[current.sourceKind] || 'Stream';
      const details = clean(current.programmeDescription || current.presenceDetails, 180);
      const duration = current.durationSec;
      const pos = status.positionSec || 0;
      // Quantize updates so the five-second broker heartbeat doesn't hammer Discord.
      const step = 30;
      const elapsed = status.paused ? pos : Math.floor(pos / step) * step;
      const dots = Math.max(0, Math.min(16, Math.round(16 * elapsed / (duration || 1))));
      const progress = status.isLive ? '🔴 Live' : duration
        ? `${time(elapsed)}  ${'━'.repeat(dots)}●${'─'.repeat(16 - dots)}  ${time(duration)}` : time(elapsed);
      const thumb = /^https:\/\/(?:i\d?\.ytimg\.com|img\.youtube\.com)\/[\w./-]+$/.test(current.thumbnail) ? current.thumbnail : null;
      section(`-# ${source}  •  ${music ? 'NOW LISTENING' : 'NOW WATCHING'}\n### ${clean(status.currentChapter?.title) || title(current)}${details ? '\n' + details : ''}\n${progress}`, artwork || thumb);
    } else {
      section(!status ? 'Choose a voice channel below to get started.' : queue.length ? 'Starting the next item…' : 'Ready for a link. Use **Play** to start streaming.');
    }
    if (queue.length) {
      panel.addSeparatorComponents(s => s);
      section(`-# UP NEXT   •   ${queue.length}\n` + queue.slice(0, 5).map((item, i) =>
        `**${i + 1}**  ${clean(item.title) || title(item)}${item.durationSec ? '  ·  ' + time(item.durationSec) : ''}`).join('\n'));
    }
  }
  panel.addActionRowComponents(row(
    playing ? button(id(status.paused ? 'resume' : 'pause'), status.paused ? '▶ Resume' : 'Ⅱ Pause', ButtonStyle.Primary, busy)
      : button(id('add'), '▶ Play', ButtonStyle.Success, busy || !status),
    button(id('skip'), 'Skip ⏭', ButtonStyle.Secondary, busy || !playing),
    button(id('queue:0'), `Queue (${queue.length})`, ButtonStyle.Secondary, busy || !queue.length),
    ...(playing ? [button(id('add'), '+ Add', ButtonStyle.Success, busy)] : [])
  ));
  panel.addActionRowComponents(row(
    button(id(music ? 'video' : 'music'), music ? 'Switch to video' : 'Switch to music', ButtonStyle.Secondary, busy || !status),
    button(id('leave'), 'Disconnect', ButtonStyle.Danger, busy || !status),
    ...(status?.alive && webUrl ? [new ButtonBuilder().setLabel('Open Web Controller').setStyle(ButtonStyle.Link).setURL(webUrl)] : [])
  ));
  panel.addActionRowComponents(row(new ChannelSelectMenuBuilder().setCustomId(id('channel'))
    .setChannelTypes(ChannelType.GuildVoice).setPlaceholder(status ? 'Switch voice channel' : 'Select a voice channel').setDisabled(busy)));
  return { flags: MessageFlags.IsComponentsV2, components: [panel], allowedMentions: { parse: [] } };
}

function queueVersion(items) {
  return createHash('sha256').update(JSON.stringify(items.map(item => item.id))).digest('hex').slice(0, 16);
}

function queuePage(status, prefix, offset, selected = -1, notice = '') {
  const items = queueOf(status);
  const start = Math.min(offset, Math.max(0, Math.floor((items.length - 1) / 10) * 10));
  const page = items.slice(start, start + 10);
  const version = queueVersion(items);
  const lines = page.map((item, i) => {
    const label = clean(item.title, 55) || 'Media';
    return `${selected === start + i ? '▸ ' : ''}**${start + i + 1}.** ${label}${item.durationSec ? ' · ' + time(item.durationSec) : ''}`;
  });
  const components = [];
  if (page.length) {
    components.push(row(new StringSelectMenuBuilder().setCustomId(prefix + 'pick:' + version)
      .setPlaceholder('Select a queued item to manage')
      .addOptions(page.map((item, i) => ({
        label: `${start + i + 1}. ${presenceText(item.title).slice(0, 80) || 'Media'}`,
        value: String(start + i), default: selected === start + i
      })))));
  }
  if (items[selected]) {
    const edit = (action, label, disabled = false) => button(prefix + action + ':' + selected + ':' + version,
      label, action === 'remove' ? ButtonStyle.Danger : ButtonStyle.Secondary, disabled);
    components.push(row(edit('top', 'Move to top', selected === 0), edit('up', '↑ Up', selected === 0),
      edit('down', '↓ Down', selected === items.length - 1), edit('remove', 'Remove')));
  }
  if (items.length > 10) components.push(row(
    button(prefix + 'queue:' + Math.max(0, start - 10), 'Previous', ButtonStyle.Secondary, !start),
    button(prefix + 'queue:' + (start + 10), 'Next', ButtonStyle.Secondary, start + 10 >= items.length)
  ));
  return { content: `### Up next · ${items.length}\n${notice ? notice + '\n' : ''}${lines.join('\n') || 'The queue is empty.'}`,
    components, allowedMentions: { parse: [] } };
}

// Only schedule this for private responses, never for the shared player.
function dismiss(interaction, seconds = 8) {
  setTimeout(() => interaction.deleteReply().catch(() => {}), seconds * 1000).unref();
}

function launcher(id, threadId) {
  const content = '**Worker `' + id + '`**' + (threadId ? '  ·  <#' + threadId + '>' : '');
  return { flags: MessageFlags.IsComponentsV2, components: [new TextDisplayBuilder().setContent(content)],
    attachments: [], allowedMentions: { parse: [] } };
}

function workerKey(message) {
  const match = /^\*\*Worker `([A-Za-z0-9_-]{1,32})`\*\*/.exec(message.components[0]?.content);
  if (match) return match[1];
  for (const component of message.components[0]?.components || []) {
    const key = component.components?.[0]?.customId;
    if (key?.startsWith(PREFIX + '|')) return key.split('|')[1];
  }
}

class StreamControlCards {
  constructor({ broker, categoryId, channelId, roleId, lobbyId, baseUrl, randomCodes, allowedUserIds = [], log = console.warn }) {
    Object.assign(this, { broker, categoryId, channelId, roleId, lobbyId, baseUrl, randomCodes, allowedUserIds, log });
    this.cards = new Map();
    this.pending = new Set();
  }

  start(client) {
    if (!(this.categoryId || this.channelId) || !this.broker.enabled) return;
    this.close();
    this.client = client;
    this.log('[stream-cards] Starting', this.categoryId ? 'category' : 'thread', 'controls in', this.categoryId || this.channelId);
    this.timer = setInterval(() => void this.refresh(), 5000);
    this.timer.unref();
    void this.refresh();
  }

  close() {
    clearInterval(this.timer);
    this.client = null;
    this.cards.clear();
    this.loaded = false;
  }

  async *history(channel) {
    let before;
    do {
      const messages = await channel.messages.fetch({ limit: 100, before });
      for (const message of messages.values()) {
        if (message.author.id === this.client.user.id) yield message;
      }
      before = messages.size === 100 ? messages.last().id : null;
    } while (before && this.client);
  }

  async restore(channel) {
    for await (const anchor of this.history(channel)) {
      const key = workerKey(anchor);
      if (key && !this.cards.has(key)) this.cards.set(key, { anchor });
    }
    this.loaded = true;
  }

  async ensureThread(channel, id, entry) {
    if (!entry.anchor) entry.anchor = await channel.send(launcher(id));
    const { anchor } = entry;
    // Threads started from messages share their ID, including after archival.
    if (!entry.room) {
      const thread = anchor.hasThread
        ? await this.client.channels.fetch(anchor.id)
        : await anchor.startThread({ name: 'Worker ' + id, autoArchiveDuration: 1440 });
      if (thread?.type !== ChannelType.PublicThread || thread.parentId !== channel.id ||
          thread.ownerId !== this.client.user.id || thread.id !== anchor.id) {
        throw new Error('Unexpected control thread');
      }
      entry.room = thread;
    }
    const thread = entry.room;
    if (thread.locked) throw new Error('Control thread is locked');
    if (thread.archived) await thread.setArchived(false);
  }

  async ensureRoom(category, id, entry, rooms) {
    const bot = this.client.user;
    const matches = rooms.get(id) || [];
    if (matches.length > 1) throw new Error('Duplicate worker channels');
    const room = matches[0] || await category.guild.channels.create({
      name: 'bot-' + id.toLowerCase(), type: ChannelType.GuildText, parent: category.id,
      topic: roomPrefix(bot.id) + id, reason: 'Dedicated worker controls'
    });
    if (!validWorkerRoom(room, category.id) ||
        !room.permissionsFor(bot).has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory])) {
      throw new Error('Check worker channel parent and bot permissions');
    }
    if (entry.room?.id !== room.id) {
      entry.artworkScope = null;
      entry.message = null;
      entry.signature = null;
      entry.scanned = false;
    }
    entry.room = room;
  }

  async restorePanel(entry, id) {
    if (entry.scanned) return;
    for await (const message of this.history(entry.room)) {
      if (workerKey(message) === id) {
        entry.message = message;
        break;
      }
    }
    entry.scanned = true;
  }

  async refresh() {
    if (this.refreshing || !this.client?.isReady() || Date.now() < this.retryAt) return;
    this.refreshing = true;
    try {
      const channel = await this.client.channels.fetch(this.categoryId || this.channelId);
      const role = this.categoryId ? this.roleId : audience(channel, this.client.user.id, this.roleId);
      const issue = this.categoryId
        ? channel?.type !== ChannelType.GuildCategory && 'STREAM_CONTROL_CATEGORY_ID must identify a category.'
        : !role && 'Check thread parent privacy and controller role.';
      const required = ['ViewChannel', 'SendMessages', 'ReadMessageHistory',
        ...(this.categoryId ? ['ManageChannels'] : ['CreatePublicThreads', 'SendMessagesInThreads'])];
      const missing = issue ? [] : channel.permissionsFor(this.client.user).missing(required);
      if (issue || missing.length) {
        this.log('[stream-cards]', channel?.id || this.categoryId || this.channelId,
          issue || 'App bot missing permissions: ' + missing.join(', '));
        this.retryAt = Date.now() + 30000;
        return;
      }
      if (!this.loaded && !this.categoryId) await this.restore(channel);
      const ids = new Set([...this.cards.keys(), ...this.broker.listWorkers().map(w => w.id).sort()]);
      const rooms = new Map();
      if (this.categoryId) {
        const prefix = roomPrefix(this.client.user.id);
        for (const child of channel.guild.channels.cache.values()) {
          if (child.parentId !== channel.id || child.type !== ChannelType.GuildText || !child.topic?.startsWith(prefix)) continue;
          const key = child.topic.slice(prefix.length);
          if (!/^[a-zA-Z0-9_-]{1,32}$/.test(key)) continue;
          ids.add(key);
          if (!rooms.has(key)) rooms.set(key, []);
          rooms.get(key).push(child);
        }
      }
      for (const id of ids) {
        if (!this.client || (!this.categoryId && audience(channel, this.client.user.id, this.roleId) !== role)) break;
        const worker = this.broker.getWorker(id);
        const entry = this.cards.get(id) || {};
        if (Date.now() < entry.retryAt) continue;
        this.cards.set(id, entry);
        try {
          if (this.categoryId) await this.ensureRoom(channel, id, entry, rooms);
          else await this.ensureThread(channel, id, entry);
          await this.restorePanel(entry, id);
          if (!this.client || (!this.categoryId && audience(channel, this.client.user.id, this.roleId) !== role)) break;
          if (this.categoryId && !validWorkerRoom(entry.room, this.categoryId)) continue;
          const scope = worker?.status?.guildId === channel.guildId && artworkScope(worker.status);
          const bytes = scope && (this.categoryId ? entry.room : channel).permissionsFor(this.client.user).has(P.AttachFiles) && this.broker.getCurrentPresenceArtwork(id, scope);
          const publicId = this.randomCodes ? this.broker.publicAccessCode(id) : id;
          const payload = card(id, worker, channel.guildId, bytes ? 'attachment://cover.jpg' : null,
            workerDashboardUrl(this.baseUrl, publicId));
          const signature = JSON.stringify([payload.components, bytes && scope]);
          if (signature !== entry.signature) {
            const retained = bytes && scope === entry.artworkScope && entry.message.attachments?.first();
            payload.attachments = retained ? [{ id: retained.id }] : [];
            if (bytes && !retained) payload.files = [{ attachment: bytes, name: 'cover.jpg' }];
            entry.message = entry.message ? await entry.message.edit(payload) : await entry.room.send(payload);
            entry.signature = signature;
            entry.artworkScope = bytes ? scope : null;
          }
          if (this.categoryId) continue;
          // Replace legacy panels only once the worker's new controls are ready.
          const link = launcher(id, entry.room.id);
          if (entry.anchor.components[0]?.content !== link.components[0].data.content) {
            entry.anchor = await entry.anchor.edit(link);
          }
        } catch (error) {
          this.log('[stream-cards] Could not update worker controls', id, error.code || error.name);
          this.cards.delete(id);
          this.loaded = false;
          if (!this.categoryId) this.retryAt = Date.now() + 30000;
          else this.cards.set(id, { retryAt: Date.now() + 30000 });
        }
      }
    } catch (error) {
      this.log('[stream-cards] Check channel privacy, role and bot access.', error.code || error.name);
      this.retryAt = Date.now() + 30000;
    } finally { this.refreshing = false; }
  }

  async handle(i) {
    if (!i.customId?.startsWith(PREFIX + '|')) return false;
    const [, workerId, from, action] = i.customId.split('|');
    const prefix = [PREFIX, workerId, from, ''].join('|');
    const role = this.categoryId
      ? this.roleId
      : audience(i.channel?.parent, i.client.user.id, this.roleId);
    const validRoom = this.categoryId
      ? validWorkerRoom(i.channel, this.categoryId)
      : this.channelId && i.channel?.type === ChannelType.PublicThread && i.channel.parentId === this.channelId;
    const reply = async content => {
      if (i.deferred) await i.editReply({ content, components: [], allowedMentions: { parse: [] } });
      else await i.reply({ ...ephemeral, content });
      dismiss(i);
      return true;
    };
    if (!validRoom ||
        this.cards.get(workerId)?.room?.id !== i.channelId ||
        (!this.categoryId && !role) || (role && !i.member?.roles?.cache?.has(role)) ||
        (this.allowedUserIds.length && !this.allowedUserIds.includes(i.user.id))) return reply('You do not have access to this player.');
    const worker = this.broker.getWorker(workerId);
    const status = worker?.status;
    const guildId = i.guildId;
    if (!worker || (status && (!status.alive || status.guildId !== guildId)) ||
        (status?.channelId || '0') !== from || (!status && action !== 'channel')) {
      return reply('This player changed. Use its latest card.');
    }
    if ((action === 'cancel' || action.startsWith('confirm:')) && !i.message?.flags.has(MessageFlags.Ephemeral)) {
      return reply('Open the confirmation first.');
    }
    if (action === 'cancel') {
      await i.update({ content: 'Canceled. Playback is unchanged.', components: [] });
      dismiss(i, 2);
      return true;
    }
    if (/^queue:\d{1,4}$/.test(action)) {
      const page = queuePage(status, prefix, Number(action.split(':')[1]));
      if (i.message.flags.has(MessageFlags.Ephemeral)) await i.update(page);
      else {
        await i.reply({ ...ephemeral, ...page });
        dismiss(i, 300);
      }
      return true;
    }
    const pick = /^pick:([a-f0-9]{16})$/.exec(action);
    const edit = /^(top|up|down|remove):(\d{1,4}):([a-f0-9]{16})$/.exec(action);
    const items = queueOf(status);
    const index = Number(pick ? i.values[0] : edit?.[2]);
    const offset = Math.floor(index / 10) * 10;
    if (pick || edit) {
      if (!i.message.flags.has(MessageFlags.Ephemeral)) return reply('Open the queue first.');
      if (!items[index] || queueVersion(items) !== (pick?.[1] || edit[3])) {
        await i.update(queuePage(status, prefix, 0, -1, 'The queue changed. Select an item again.'));
        return true;
      }
      if (pick) {
        await i.update(queuePage(status, prefix, offset, index));
        return true;
      }
    }
    if (action === 'add') {
      await i.showModal(new ModalBuilder().setCustomId(prefix + 'play').setTitle('Play or add to queue')
        .addLabelComponents(label => label.setLabel('Media URL or ShareTV slug').setTextInputComponent(
          new TextInputBuilder().setCustomId('source').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2048))));
      return true;
    }
    const confirmations = {
      music: ['Switch to music', 'Audio will come through the bot’s voice. The stream will show a visualizer. Playback may briefly restart.'],
      video: ['Switch to video', 'Video and audio will return to the Go Live stream. Open the stream to hear it. Playback may briefly restart.'],
      leave: ['Disconnect', 'This ends playback, clears the queue and disconnects the worker.']
    };
    if (Object.hasOwn(confirmations, action)) {
      const [label, content] = confirmations[action];
      await i.reply({ ...ephemeral, content, components: [row(
        button(prefix + 'confirm:' + action, label, action === 'leave' ? ButtonStyle.Danger : ButtonStyle.Primary),
        button(prefix + 'cancel', 'Cancel'))] });
      dismiss(i, 120);
      return true;
    }
    const operations = { channel: status ? 'move' : 'join', play: 'play', pause: 'pause', resume: 'resume',
      skip: 'skip', 'confirm:music': 'toggle-music-mode', 'confirm:video': 'toggle-music-mode', 'confirm:leave': 'stop' };
    if (!edit && !Object.hasOwn(operations, action)) return reply('Unknown player action.');
    if (this.pending.has(workerId)) return reply('This player is already processing a command.');
    const operation = edit ? (edit[1] === 'remove' ? 'remove-queued' : 'reorder') : operations[action];
    const channelId = action === 'channel' ? i.values[0] : from;
    if (channelId === this.lobbyId || !channelId) return reply('Select a regular voice channel.');
    if (action === 'channel' && channelId === from) return reply('Already in that voice channel.');
    this.pending.add(workerId);
    try {
      if (edit || action.startsWith('confirm:')) await i.deferUpdate();
      else await i.deferReply({ flags: MessageFlags.Ephemeral });
      const access = await this.broker.request('operator-channels', { userId: i.user.id, guildIds: [guildId] }, workerId);
      const permitted = id => access.ok && access.availableChannels?.some(c => c.guildId === guildId && c.id === id);
      if (!permitted(channelId) || (status && !permitted(from))) return await reply('You and this worker both need access to the voice channels involved.');
      const payload = { guildId, channelId, requestedBy: i.user.id,
        expectedVoice: { guildId, channelId: status ? from : channelId, idle: !status,
          operatorGuildId: guildId, operatorChannelId: channelId, operatorUserId: i.user.id, operatorMustBePresent: false } };
      if (operation === 'play') payload.source = i.fields.getTextInputValue('source').trim();
      if (operation === 'toggle-music-mode') payload.enabled = action === 'confirm:music';
      let destination = index;
      if (edit) {
        if (operation === 'remove-queued') payload.queueId = items[index].id;
        else {
          destination = edit[1] === 'top' ? 0 : index + (edit[1] === 'up' ? -1 : 1);
          if (!items[destination]) return await reply('This item cannot move any further.');
          payload.ids = items.map(item => item.id);
          payload.ids.splice(destination, 0, ...payload.ids.splice(index, 1));
        }
      }
      const result = await this.broker.request(operation, payload, workerId);
      void this.refresh();
      if (edit && result?.status?.guildId === guildId && result.status.channelId === from) {
        const selected = result.ok && operation === 'reorder' ? queueOf(result.status).findIndex(item => item.id === items[index].id) : -1;
        await i.editReply(queuePage(result.status, prefix, selected < 0 ? offset : Math.floor(selected / 10) * 10,
          selected, !result.ok ? 'Queue changed. Select an item again.' : selected < 0 ? 'Item removed.' : 'Queue updated.'));
        return true;
      }
      if (!result?.ok || edit) return await reply('The worker could not complete that action. Check the source, voice access and worker settings.');
      const feedback = { join: 'Joined', move: 'Switched to', play: result.detail?.queued ? 'Added to the queue.' : 'Playback requested.',
        pause: 'Paused.', resume: 'Resumed.', skip: 'Skipped.', stop: 'Disconnected.',
        'toggle-music-mode': payload.enabled ? 'Music mode enabled.' : 'Video mode enabled.' };
      return await reply(result.detail?.noOp ? 'Nothing to change.' : feedback[operation] + (action === 'channel' ? ' <#' + channelId + '>.' : ''));
    } catch (error) {
      this.log('[stream-cards] Command failed', workerId, operation, error.code || error.name);
      return await reply('Could not confirm the action. Check the player before trying again.');
    } finally { this.pending.delete(workerId); }
  }
}

module.exports = { StreamControlCards, audience, card, queuePage };
