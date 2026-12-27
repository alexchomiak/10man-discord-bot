'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, PermissionsBitField, PermissionFlagsBits: P, ChannelType, TextDisplayComponent, ContainerComponent } = require('discord.js');
const { StreamControlCards, card, audience, queuePage } = require('../src/streamControlCards');

function fixture() {
  const rules = new Map();
  rules.set('guild', { id: 'guild', type: 0, deny: new PermissionsBitField(P.ViewChannel), allow: new PermissionsBitField() });
  rules.set('role', { id: 'role', type: 0, allow: new PermissionsBitField(P.ViewChannel) });
  const channel = { id: 'deck', type: ChannelType.GuildText, guildId: 'guild', permissionOverwrites: { cache: rules },
    permissionsFor: () => new PermissionsBitField(P.Administrator) };
  const status = { guildId: 'guild', channelId: '11', alive: true, inChannel: true,
    current: { title: 'Movie', sourceKind: 'jellyfin', thumbnail: 'https://private/secret', durationSec: 3600, presenceDetails: 'Overview' },
    queue: [{ isFiller: true, title: 'buffer' }, ...Array.from({ length: 12 }, (_, i) => ({ id: 'q' + i, title: 'Episode ' + (i + 1) }))] };
  const worker = { id: 'one', status, profile: { displayName: 'Cinema', avatarUrl: 'https://cdn.discordapp.com/a.png' } };
  const calls = [], replies = [];
  const broker = { enabled: true, getWorker: () => worker, listWorkers: () => [worker], publicAccessCode: () => 'abcdef',
    getCurrentPresenceArtwork: () => Buffer.from('mock'),
    request: async (op, payload, id) => {
      calls.push({ op, payload, id });
      if (op === 'operator-channels') return { ok: true, availableChannels: ['11', '22'].map(id => ({ guildId: 'guild', id })) };
      if (op === 'reorder') status.queue = payload.ids.map(id => status.queue.find(item => item.id === id));
      if (op === 'remove-queued') status.queue = status.queue.filter(item => item.id !== payload.queueId);
      return { ok: true, status };
    } };
  const deck = new StreamControlCards({ broker, channelId: 'deck', roleId: 'role', baseUrl: 'https://player.example/view/', randomCodes: true });
  const response = data => replies.push(JSON.parse(JSON.stringify(data)));
  const client = { user: { id: 'bot' }, channels: { fetch: async () => channel }, isReady: () => true };
  const thread = { type: ChannelType.PublicThread, parent: channel, parentId: channel.id, id: 'thread', ownerId: 'bot' };
  deck.cards.set('one', { room: thread });
  const click = (action, extra = {}) => deck.handle({ customId: 'deck|one|11|' + action,
    channel: thread, client, channelId: thread.id, guildId: 'guild', user: { id: 'user' }, member: { roles: { cache: new Set(['role']) } },
    message: { flags: { has: () => true } }, reply: response, update: response, showModal: response, editReply: response,
    deferReply() { this.deferred = true; }, deferUpdate() { this.deferred = true; }, ...extra });
  return { thread, broker, client, deck, click, worker, status, calls, replies, channel, rules };
}

test('V2 worker panel uses scoped art, five upcoming items and no raw sources or filler', () => {
  const { worker } = fixture();
  const result = card('one', worker, 'guild', 'attachment://cover.jpg', 'https://player.example/one');
  const raw = JSON.stringify(result);
  assert.equal(result.flags, MessageFlags.IsComponentsV2);
  assert.match(raw, /Episode 5/);
  assert.doesNotMatch(raw, /Episode 6|secret|buffer/);
  assert.match(raw, /Queue \(12\)/);
  assert.match(raw, /Open Web Controller/);
  assert.match(raw, /attachment:\/\/cover.jpg/);
  const foreign = JSON.stringify(card('one', worker, 'other', null, 'https://player.example/one'));
  assert.doesNotMatch(foreign, /Movie|Episode|Controller|Cinema/);
  assert.match(JSON.stringify(card('one', null, 'guild')), /OFFLINE/);
});

test('editing in place survives restarts and keeps stable public URL until code rotation', async () => {
  const { channel, client, broker, deck, status, thread } = fixture();
  deck.cards.clear();
  const anchors = new Map();
  channel.messages = { fetch: async () => anchors };
  client.channels.fetch = async id => id === 'deck' ? channel : thread;
  let created = 0;
  channel.send = async data => {
    const anchor = { id: thread.id, author: client.user,
      async startThread(options) {
        assert.equal(options.name, 'Worker one');
        created++;
        this.hasThread = true;
        return thread;
      },
      async edit(payload) {
        this.components = [new TextDisplayComponent(payload.components[0].toJSON())];
        return this;
      } };
    anchors.set(anchor.id, anchor);
    return anchor.edit(data);
  };
  const history = new Map(), sent = [], edits = [];
  thread.messages = { fetch: async () => history };
  thread.send = async data => {
    sent.push(data);
    const message = { author: client.user, components: [new ContainerComponent(data.components[0].toJSON())],
      edit: async data => { edits.push(data); return message; } };
    history.set('one', message);
    return message;
  };
  deck.client = client;
  await deck.refresh();
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent), /https:\/\/player.example\/view\/abcdef/);
  assert.match(anchors.get(thread.id).components[0].content, /<#thread>/);
  thread.archived = true;
  thread.setArchived = async value => { thread.archived = value; };
  status.positionSec = 5;
  await deck.refresh();
  assert.equal(thread.archived, false);
  assert.equal(edits.length, 0);
  deck.close();
  deck.client = client;
  broker.publicAccessCode = () => 'ghijkl';
  await deck.refresh();
  assert.equal(sent.length, 1);
  assert.equal(created, 1);
  assert.equal(edits.length, 1);
  assert.match(JSON.stringify(edits), /ghijkl/);
  status.paused = true;
  await deck.refresh();
  assert.match(JSON.stringify(edits.at(-1)), /Resume/);
});

test('private audience, role, channel, allowlist, stale destinations and inaccessible moves fail closed', async () => {
  const { rules, channel, click, calls, deck } = fixture();
  assert.equal(audience(channel, 'bot'), 'role');
  assert.equal(audience(channel, 'bot', 'wrong'), null);
  await click('pause', { channelId: 'other' });
  await click('pause', { member: {} });
  await click('pause', { customId: 'deck|one|22|pause' });
  deck.allowedUserIds = ['other'];
  await click('skip');
  deck.allowedUserIds = [];
  rules.set('other', { ...rules.get('role'), id: 'other' });
  await click('pause');
  rules.delete('other');
  rules.get('guild').deny = new PermissionsBitField();
  await click('pause');
  assert.equal(calls.length, 0);
  rules.get('guild').deny = new PermissionsBitField(P.ViewChannel);
  await click('channel', { values: ['33'] });
  assert.deepEqual(calls.map(c => c.op), ['operator-channels']);
});

test('join, switch and playback commands guard voice and use the selected worker', async () => {
  const { click, worker, status, calls, replies } = fixture();
  worker.status = null;
  await click('channel', { customId: 'deck|one|0|channel', values: ['11'] });
  assert.equal(calls.at(-1).op, 'join');
  assert.equal(calls.at(-1).payload.expectedVoice.idle, true);
  worker.status = status;
  await click('channel', { values: ['22'] });
  const move = calls.at(-1);
  assert.equal(move.op, 'move');
  assert.equal(move.payload.expectedVoice.channelId, '11');
  assert.equal(move.payload.channelId, '22');
  await click('add');
  assert.equal(replies.at(-1).custom_id, 'deck|one|11|play');
  await click('play', { fields: { getTextInputValue: () => 'slug' } });
  assert.equal(calls.at(-1).payload.source, 'slug');
  for (const action of ['pause', 'resume', 'skip']) {
    await click(action);
    assert.equal(calls.at(-1).op, action);
    assert.equal(calls.at(-1).id, 'one');
  }
});

test('mode changes explain routing and require confirmation in both directions', async () => {
  const { click, calls, replies } = fixture();
  for (const mode of ['music', 'video']) {
    const before = calls.length;
    await click(mode);
    assert.match(replies.at(-1).content, mode === 'music' ? /visualizer/ : /Go Live/);
    await click('cancel');
    assert.equal(calls.length, before);
    await click('confirm:' + mode);
    assert.equal(calls.at(-1).op, 'toggle-music-mode');
    assert.equal(calls.at(-1).payload.enabled, mode === 'music');
  }
});

test('queue edits use stable IDs, page across boundaries and reject stale selections', async () => {
  const { status, click, calls, replies } = fixture();
  await click('queue:10');
  const pick = replies.at(-1).components[0].components[0].custom_id;
  await click('', { customId: pick, values: ['10'] });
  const press = async idx => click('', { customId: replies.at(-1).components[1].components[idx].custom_id });
  await press(1);
  assert.equal(calls.at(-1).payload.ids[9], 'q10');
  await press(2);
  assert.equal(calls.at(-1).payload.ids[10], 'q10');
  await press(0);
  assert.equal(calls.at(-1).payload.ids[0], 'q10');
  await press(3);
  assert.equal(calls.at(-1).payload.queueId, 'q10');
  const stale = queuePage(status, 'deck|one|11|', 0, 2).components[1].toJSON().components[3].custom_id;
  status.queue.shift();
  const before = calls.length;
  await click('', { customId: stale });
  assert.match(replies.at(-1).content, /queue changed/);
  assert.equal(calls.length, before);
});

test('legacy card becomes a thread link only after the new player is posted', async () => {
  const { deck, client, worker, channel, thread } = fixture();
  deck.cards.clear();
  deck.client = client;
  const events = [];
  const anchor = { author: client.user, id: thread.id,
    components: [new ContainerComponent(card('one', worker, 'guild').components[0].toJSON())],
    startThread: async () => thread,
    edit: async link => { events.push(link.components[0].data.content); return anchor; } };
  channel.messages = { fetch: async () => new Map([[anchor.id, anchor]]) };
  thread.messages = { fetch: async () => new Map() };
  thread.send = async () => { events.push('player'); return {}; };
  await deck.refresh();
  assert.deepEqual(events, ['player', '**Worker `one`**  ·  <#thread>']);
});

test('rejects another worker thread and parent channel controls', async () => {
  const { click, calls, channel } = fixture();
  await click('pause', { customId: 'deck|two|11|pause' });
  await click('pause', { channel, channelId: 'deck' });
  assert.equal(calls.length, 0);
});

test('private receipts expire before confirmations and queue editors', async t => {
  const timers = new Map();
  t.mock.method(global, 'setTimeout', (callback, ms) => {
    timers.set(ms, callback);
    return { unref() {} };
  });
  const { click } = fixture();
  const deleted = [];
  for (const action of ['pause', 'leave', 'queue:0']) {
    await click(action, { message: { flags: { has: () => false } }, deleteReply: async () => deleted.push(action) });
  }
  timers.get(8000)();
  assert.deepEqual(deleted, ['pause']);
  timers.get(120000)();
  assert.deepEqual(deleted, ['pause', 'leave']);
  timers.get(300000)();
  assert.deepEqual(deleted, ['pause', 'leave', 'queue:0']);
});

function categoryFixture() {
  const f = fixture();
  const { channel, client, deck, broker, worker } = f;
  const created = [], sent = [], edits = [];
  const cache = new Map();
  const category = { ...channel, id: 'category', type: ChannelType.GuildCategory,
    guild: { channels: { cache, create: async options => {
      created.push(options);
      const history = new Map();
      const room = { ...channel, ...options, id: 'channel-' + created.length,
        parent: category, parentId: options.parent,
        messages: { fetch: async () => history },
        send: async data => {
          sent.push(data);
          const message = { author: client.user,
            components: [new ContainerComponent(data.components[0].toJSON())],
            async edit(payload) { edits.push(payload); return message; } };
          history.set('panel', message);
          return message;
        } };
      cache.set(room.id, room);
      return room;
    } } } };
  cache.set('unrelated', { ...channel, name: 'bot-one', parentId: category.id });
  client.channels.fetch = async id => id === category.id ? category : channel;
  deck.categoryId = category.id;
  deck.cards.clear();
  deck.client = client;
  const workers = [worker, { id: 'two', status: null }];
  broker.listWorkers = () => workers;
  broker.getWorker = id => workers.find(w => w.id === id);
  return { ...f, category, cache, workers, created, sent, edits };
}

test('category creates one player per worker and reuses renamed channels and offline cards after restart', async () => {
  const { deck, client, created, sent, edits, cache, workers, category } = categoryFixture();
  await deck.refresh();
  await deck.refresh();
  assert.deepEqual(created.map(o => o.name), ['bot-one', 'bot-two']);
  assert.ok(created.every(o => o.type === ChannelType.GuildText && o.parent === category.id));
  assert.equal(sent.length, 2);
  assert.equal(edits.length, 0);
  cache.get('channel-1').name = 'cinema';
  workers.pop();
  deck.close();
  deck.client = client;
  await deck.refresh();
  assert.equal(created.length, 2);
  assert.equal(sent.length, 2);
  assert.equal(edits.length, 2);
  assert.match(JSON.stringify(edits[1]), /OFFLINE/);
  cache.delete('channel-1');
  await deck.refresh();
  assert.equal(created.length, 3);
  assert.equal(sent.length, 3);
});

test('category rejects old threads, moved rooms and wrong worker channels', async () => {
  const { deck, click, calls, cache } = categoryFixture();
  await deck.refresh();
  const room = cache.get('channel-1');
  const press = channel => click('pause', { channel, channelId: channel.id });
  await click('pause');
  await press(cache.get('channel-2'));
  assert.equal(calls.length, 0);
  await press(room);
  assert.equal(calls.at(-1).op, 'pause');
  const count = calls.length;
  room.parentId = 'elsewhere';
  await press(room);
  assert.equal(calls.length, count);
});

test('category reports missing bot permissions and resumes without explicit visibility rules', async () => {
  const { deck, rules, category, created } = categoryFixture();
  const logs = [];
  deck.log = (...args) => logs.push(args.join(' '));
  rules.clear();
  category.permissionsFor = () => new PermissionsBitField([P.ViewChannel, P.ReadMessageHistory, P.SendMessages]);
  await deck.refresh();
  assert.match(logs.at(-1), /ManageChannels/);
  assert.equal(created.length, 0);
  deck.retryAt = 0;
  category.permissionsFor = () => new PermissionsBitField(P.Administrator);
  await deck.refresh();
  assert.equal(created.length, 2);
  assert.ok(created.every(options => !('permissionOverwrites' in options)));
});

test('without a pinned category role, Discord visibility and the user allowlist govern access', async () => {
  const { deck, rules, cache, click, calls } = categoryFixture();
  deck.roleId = '';
  rules.clear();
  await deck.refresh();
  const channel = cache.get('channel-1');
  const context = { channel, channelId: channel.id, member: { roles: { cache: new Set() } } };
  deck.allowedUserIds = ['someone-else'];
  await click('pause', context);
  assert.equal(calls.length, 0);
  deck.allowedUserIds = [];
  await click('pause', context);
  assert.equal(calls.at(-1).op, 'pause');
});

test('a pinned category accepts other viewers but only the pinned role can operate the player', async () => {
  const { deck, rules, sent, cache, click, calls, replies } = categoryFixture();
  rules.set('viewer', { ...rules.get('role'), id: 'viewer' });
  rules.set('member', { ...rules.get('role'), id: 'member', type: 1 });
  await deck.refresh();
  assert.equal(sent.length, 2);
  const channel = cache.get('channel-1');
  const context = { channel, channelId: channel.id };
  await click('pause', { ...context, member: { roles: { cache: new Set(['viewer']) } } });
  assert.match(replies.at(-1).content, /do not have access/);
  assert.equal(calls.length, 0);
  await click('pause', context);
  assert.equal(calls.at(-1).op, 'pause');
  channel.permissionOverwrites = { cache: new Map(rules) };
  channel.permissionOverwrites.cache.set('outsider', { ...rules.get('role'), id: 'outsider' });
  const before = calls.length;
  await click('pause', context);
  assert.ok(calls.length > before);
});
