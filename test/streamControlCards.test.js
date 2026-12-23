'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, PermissionsBitField, PermissionFlagsBits: P, ChannelType, ContainerComponent } = require('discord.js');
const { StreamControlCards, card, audience, queuePage } = require('../src/streamControlCards');

function fixture() {
  const rules = new Map();
  rules.set('guild', { id: 'guild', type: 0, deny: new PermissionsBitField(P.ViewChannel), allow: new PermissionsBitField() });
  rules.set('role', { id: 'role', type: 0, allow: new PermissionsBitField(P.ViewChannel) });
  const channel = { type: ChannelType.GuildText, guildId: 'guild', permissionOverwrites: { cache: rules },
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
  const click = (action, extra = {}) => deck.handle({ customId: 'deck|one|11|' + action,
    channel, client, channelId: 'deck', guildId: 'guild', user: { id: 'user' }, member: { roles: { cache: new Set(['role']) } },
    message: { flags: { has: () => true } }, reply: response, update: response, showModal: response, editReply: response,
    deferReply() { this.deferred = true; }, deferUpdate() { this.deferred = true; }, ...extra });
  return { broker, client, deck, click, worker, status, calls, replies, channel, rules };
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
  const { channel, client, broker, deck, status } = fixture();
  const history = new Map(), sent = [], edits = [];
  channel.messages = { fetch: async () => history };
  channel.send = async data => {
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
  status.positionSec = 5;
  await deck.refresh();
  assert.equal(edits.length, 0);
  deck.close();
  deck.client = client;
  broker.publicAccessCode = () => 'ghijkl';
  await deck.refresh();
  assert.equal(sent.length, 1);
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
