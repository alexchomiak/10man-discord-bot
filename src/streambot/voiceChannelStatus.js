'use strict';

const DISCORD_ID = /^\d{17,20}$/;
const validStatus = value => value === null || typeof value === 'string' && value.length <= 500;

// The SDK caches status-update events but does not fetch a channel's current
// status when its normal channel object is fetched. Request the ephemeral
// channel metadata over the existing gateway before replacing it.
function readStatus(client, guildId, channelId, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      client.removeListener('raw', receive);
      if (error) reject(error);
      else resolve(value);
    };
    const receive = packet => {
      if (packet?.d?.guild_id !== guildId) return;
      if (packet.t !== 'CHANNEL_INFO' || !Array.isArray(packet.d.channels)) return;
      const info = packet.d.channels.find(channel => channel.id === channelId);
      if (!info || info.status === undefined) finish(null, null);
      else if (validStatus(info.status)) finish(null, info.status);
    };
    timer = setTimeout(() => finish(new Error('Voice channel status unavailable')), timeoutMs);
    timer.unref?.();
    client.on('raw', receive);
    try { client.ws.broadcast({ op: 43, d: { guild_id: guildId, fields: ['status'] } }); }
    catch (error) { finish(error); }
  });
}

async function applyVoiceChannelStatus(client, payload, getStatus = readStatus) {
  const { guildId, channelId, value, expected } = payload || {};
  if (!DISCORD_ID.test(guildId || '') || !DISCORD_ID.test(channelId || '') || !validStatus(value) ||
      (expected !== undefined && !validStatus(expected))) return { ok: false };
  const channel = client.channels?.cache?.get(channelId);
  if (!channel || String(channel.guildId || channel.guild?.id) !== guildId ||
      ![2, 'GUILD_VOICE'].includes(channel.type)) return { ok: false };
  const member = channel.guild?.members?.me || channel.guild?.members?.cache?.get(client.user?.id);
  try {
    const permissions = channel.permissionsFor(member);
    if (!permissions?.has('SET_VOICE_CHANNEL_STATUS') ||
        (member?.voice?.channelId !== channelId && !permissions.has('MANAGE_CHANNELS'))) return { ok: false };
    const previous = await getStatus(client, guildId, channelId);
    if (!validStatus(previous)) return { ok: false };
    if (expected !== undefined && previous !== expected) return { ok: false, changedExternally: true };
    if (previous !== value) {
      await client.api.channels(channelId, 'voice-status').put({ data: { status: value } });
    }
    return { ok: true, previous };
  } catch { return { ok: false }; }
}

module.exports = { applyVoiceChannelStatus, readStatus };
