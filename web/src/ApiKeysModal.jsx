import React, { useEffect, useState } from 'react';

const labels = {
  monitoring: 'Monitoring and diagnostics',
  playback: 'Playback and queues',
  workers: 'Worker management',
  scheduling: 'Scheduled streams',
  'discord-admin': 'Discord administration'
};

export default function ApiKeysModal({ request, close }) {
  const [keys, setKeys] = useState([]);
  const [name, setName] = useState('');
  const [days, setDays] = useState(7);
  const [scopes, setScopes] = useState(['monitoring']);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    const data = await request('/api/admin/api-keys');
    setKeys(data.keys);
  };
  useEffect(() => { refresh().catch(failure => setError(failure.message)); }, []);
  const create = async event => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request('/api/admin/api-keys', {
        method: 'POST', body: JSON.stringify({ name, scopes, expiresInDays: Number(days) })
      });
      setSecret(result.key.secret);
      setName('');
      await refresh();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const revoke = async key => {
    if (!window.confirm(`Revoke "${key.name}"? It will immediately lose API access.`)) return;
    setBusy(true);
    setError('');
    try {
      await request(`/api/admin/api-keys/${key.id}`, { method: 'DELETE' });
      setSecret(value => value.startsWith(`cmk_${key.id}.`) ? '' : value);
      await refresh();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  return <div className="modal-backdrop" onMouseDown={close}>
    <section className="modal api-keys-modal" role="dialog" aria-modal="true" aria-label="API keys" onMouseDown={event => event.stopPropagation()}>
      <header className="api-keys-header"><div><div className="eyebrow highlight">APP CONTROL</div><h2>API keys</h2></div><button className="secondary-button" onClick={close} aria-label="Close API keys">×</button></header>
      <p>Grant a tool permission to control and monitor your instance. Keys can be revoked at any time.</p>
      {secret && <div className="api-key-secret"><strong>Copy your new key</strong><p>This is the only time the full key is displayed.</p><input readOnly value={secret} aria-label="New API key" onFocus={event => event.target.select()} /><button className="secondary-button" onClick={async () => { try { await navigator.clipboard.writeText(secret); } catch { setError('Select and copy the key manually.'); } }}>Copy key</button></div>}
      <form onSubmit={create} className="api-key-form">
        <div className="api-key-fields"><label>Name<input required maxLength={80} value={name} onChange={event => setName(event.target.value)} placeholder="Diagnostics harness" /></label><label>Expires in (days)<input type="number" min={1} max={365} required value={days} onChange={event => setDays(event.target.value)} /></label></div>
        <fieldset><legend>Permissions</legend>{Object.entries(labels).map(([scope, label]) => <label key={scope} className="api-key-permission"><input type="checkbox" checked={scopes.includes(scope)} onChange={event => setScopes(previous => event.target.checked ? [...previous, scope] : previous.filter(value => value !== scope))} />{label}</label>)}</fieldset>
        <button className="primary-button" disabled={busy || !scopes.length}>Generate key</button>
      </form>
      <h3>Existing keys</h3>
      {!keys.length && <p>No API keys created.</p>}
      {keys.map(key => <article className="api-key-row" key={key.id}><div><strong>{key.name}</strong><small>{key.scopes.map(scope => labels[scope]).join(' · ')}</small><small>{key.expiresAt <= Date.now() ? 'Expired' : `Expires ${new Date(key.expiresAt).toLocaleDateString()}`}</small></div><button className="secondary-button" disabled={busy} onClick={() => revoke(key)}>Revoke</button></article>)}
      {error && <div className="error-note" role="alert">{error}</div>}
    </section>
  </div>;
}
