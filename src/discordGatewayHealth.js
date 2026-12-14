'use strict';

// Discord.js handles ordinary reconnects. A responsive event loop can still
// have a dead Gateway, so the process supervisor's IPC heartbeat cannot catch it.
function watchDiscordGateway(client, { onStalled, log = console.error,
  timeoutMs = 300000, intervalMs = 15000, now = Date.now,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  let unavailableSince = now();
  let stopped = false;
  const describe = error => String(error?.code || error?.name || 'Error');
  const onError = error => log(`[discord-gateway] client error ${describe(error)}`);
  const onShardError = (error, shardId) => log(`[discord-gateway] shard=${shardId} error ${describe(error)}`);
  const unavailableShards = new Set();
  const unavailable = (_event, shardId) => unavailableShards.add(shardId);
  const reconnecting = shardId => unavailableShards.add(shardId);
  const restored = shardId => unavailableShards.delete(shardId);
  client.on('shardDisconnect', unavailable);
  client.on('shardReconnecting', reconnecting);
  client.on('shardReady', restored);
  client.on('shardResume', restored);
  client.on('error', onError);
  client.on('shardError', onShardError);
  const timer = setIntervalFn(() => {
    if (stopped) return;
    if (client.isReady() && unavailableShards.size === 0) { unavailableSince = now(); return; }
    if (now() - unavailableSince < timeoutMs) return;
    stopped = true;
    log(`[discord-gateway] unavailable for ${timeoutMs}ms; restarting app process`);
    onStalled();
  }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearIntervalFn(timer);
    client.off('shardDisconnect', unavailable);
    client.off('shardReconnecting', reconnecting);
    client.off('shardReady', restored);
    client.off('shardResume', restored);
    client.off('error', onError);
    client.off('shardError', onShardError);
  };
}

function loginDiscordWithRetry({ initialClient, createClient, configure, token, onStalled,
  log = console.error, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  watch = watchDiscordGateway }) {
  let client = initialClient, retry = null, stopped = false, failures = 0;
  let stopWatch = () => {};
  async function attempt() {
    const current = client;
    configure(current);
    stopWatch = watch(current, { onStalled, log });
    try { await current.login(token); }
    catch (error) {
      stopWatch();
      if (stopped) return;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
      log(`[discord-gateway] login failed code=${error?.code || error?.name || 'Error'}; retrying in ${delay}ms`);
      client = createClient();
      retry = setTimeoutFn(() => { retry = null; void attempt(); }, delay);
    }
  }
  void attempt();
  return async () => {
    stopped = true;
    clearTimeoutFn(retry);
    try { await client.destroy(); }
    finally { stopWatch(); }
  };
}

module.exports = { watchDiscordGateway, loginDiscordWithRetry };
