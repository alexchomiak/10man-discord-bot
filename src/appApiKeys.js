'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCOPES = ['monitoring', 'playback', 'workers', 'scheduling', 'discord-admin'];
const KEY_PATTERN = /^cmk_([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

class AppApiKeys {
  constructor(filePath, now = Date.now) {
    this.filePath = filePath;
    this.now = now;
    this.keys = [];
    if (filePath && fs.existsSync(filePath)) {
      if (fs.statSync(filePath).size > 1024 * 1024) throw new Error('API key store too large.');
      this.keys = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(this.keys) || this.keys.length > 100 || this.keys.some(key =>
        !key || !/^[a-f0-9]{24}$/.test(key.id) || !/^[a-f0-9]{64}$/.test(key.hash) ||
        !Number.isFinite(key.expiresAt) || !Array.isArray(key.scopes) ||
        !key.scopes.length || key.scopes.some(scope => !SCOPES.includes(scope)))) throw new Error('Invalid API key store.');
    }
    this.usage = new Map();
  }

  save(keys) {
    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, this.filePath);
      } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    }
    this.keys = keys;
  }

  list() {
    return this.keys.map(({ hash, ...key }) => ({ ...key, lastUsedAt: this.usage.get(key.id)?.lastUsedAt || null }));
  }

  create({ name, scopes, expiresInDays = 7 } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\u0000-\u001f]/.test(name) ||
        !Array.isArray(scopes) || !scopes.length || scopes.some(scope => !SCOPES.includes(scope)) ||
        !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) throw new Error('Provide a name, permissions and an expiry of 1–365 days.');
    const active = this.keys.filter(key => key.expiresAt > this.now());
    if (active.length >= 100) throw new Error('Maximum 100 API keys.');
    const id = crypto.randomBytes(12).toString('hex');
    const secret = `cmk_${id}.${crypto.randomBytes(32).toString('base64url')}`;
    const key = { id, name: name.trim(), scopes: [...new Set(scopes)], createdAt: this.now(),
      expiresAt: this.now() + expiresInDays * 86400000, hash: digest(secret) };
    this.save([...active, key]);
    for (const id of this.usage.keys()) if (!active.some(entry => entry.id === id)) this.usage.delete(id);
    return { ...this.list().find(entry => entry.id === id), secret };
  }

  revoke(id) {
    if (!this.keys.some(key => key.id === id)) return false;
    this.save(this.keys.filter(key => key.id !== id));
    this.usage.delete(id);
    return true;
  }

  authenticate(secret) {
    const match = KEY_PATTERN.exec(secret || '');
    if (!match) return null;
    const key = this.keys.find(entry => entry.id === match[1]);
    if (!key || key.expiresAt <= this.now() || !/^[a-f0-9]{64}$/.test(key.hash) ||
        !crypto.timingSafeEqual(Buffer.from(key.hash, 'hex'), Buffer.from(digest(secret), 'hex'))) return null;
    const now = this.now();
    const usage = this.usage.get(key.id) || { window: now, count: 0 };
    if (now - usage.window >= 60000) { usage.window = now; usage.count = 0; }
    usage.lastUsedAt = now;
    usage.count++;
    this.usage.set(key.id, usage);
    return { id: key.id, scopes: key.scopes, throttled: usage.count > 180 };
  }
}

module.exports = { AppApiKeys, SCOPES };
