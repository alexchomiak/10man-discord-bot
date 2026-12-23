'use strict';

const path = require('node:path');
const { superviseChildren } = require('./superviseChildren');

function processSpecs(env = process.env) {
  const mode = env.MODE || 'all';
  const streambotConfigured = Boolean(env.SELF_BOT_TOKEN || env.STREAMBOT_IDS);
  const specs = [];
  if (mode === 'bot' || mode === 'all') {
    specs.push({ name: 'CS bot', messageRole: 'admin', script: path.join(__dirname, 'index.js') });
  }
  if (mode === 'streambot' || (mode === 'all' && streambotConfigured)) {
    specs.push(...require('./streambot/supervisor').workerSpecs(env));
  }

  for (const spec of specs) {
    spec.env = { ...spec.env, DOT_BOT_TOKEN: undefined, DOT_API_KEY: undefined, DOT_ADMIN_KEY: undefined };
  }
  if ((mode === 'bot' || mode === 'all') && env.DOT_ENABLED === 'true') {
    const reused = Object.entries(env).some(([name, value]) =>
      (name === 'DISCORD_TOKEN' || /^SELF_BOT_TOKEN(?:_|$)/.test(name)) && value && value === env.DOT_BOT_TOKEN);
    if (reused) {
      console.error('[launcher] Dot disabled. DOT_BOT_TOKEN must belong to a separate bot.');
    } else {
      const keys = ['PATH', 'HOME', 'NODE_EXTRA_CA_CERTS', 'DOT_BOT_TOKEN', 'DOT_GUILD_ID',
        'DOT_OWNER_ID', 'DOT_DISCORD_USER_ID', 'DOT_API_KEY', 'DOT_URL'];
      specs.push({
        name: 'Dot voice', messageRole: 'dot',
        script: path.join(__dirname, '..', 'tools', 'dot-sidecar', 'discord.cjs'),
        inheritEnv: false,
        env: Object.fromEntries(keys.map(key => [key, env[key]]))
      });
    }
  }
  return specs;
}

module.exports = { processSpecs };

if (require.main === module) {
  const specs = processSpecs();
  const mode = process.env.MODE || 'all';
  if (!specs.length) {
    console.error(`[launcher] no processes configured for MODE=${mode}`);
    process.exit(1);
  }
  superviseChildren(specs, { label: 'launcher' });
}
