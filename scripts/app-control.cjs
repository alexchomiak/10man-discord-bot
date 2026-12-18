'use strict';

// Remote test harness. Credentials are read from the environment and never
// echoed. Every operation is explicit, including joining and altering a queue.
const base = process.env.CHOMIRACK_API_URL;
const key = process.env.CHOMIRACK_API_KEY;
const [command, workerId, json = '{}'] = process.argv.slice(2);

async function request(method, route, body) {
  const response = await fetch(new URL(route, base), {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'error', signal: AbortSignal.timeout(65000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${data.error || 'Request failed'}`);
  return data;
}

async function main() {
  if (!base || !key || !command) throw new Error('Set CHOMIRACK_API_URL and CHOMIRACK_API_KEY. Commands: workers, commands, control, action, metrics, events, capture, benchmark.');
  const configured = new URL(base);
  if (configured.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(configured.hostname)) throw new Error('Use an HTTPS API URL.');
  if (command === 'workers' || command === 'commands') return request('GET', `/api/v1/${command}`);
  if (command === 'control') return request('POST', '/api/v1/control', JSON.parse(workerId || '{}'));
  if (!/^[\w-]{1,32}$/.test(workerId || '')) throw new Error('Supply an explicit worker ID.');
  const route = `/api/v1/workers/${workerId}`;
  if (command === 'action') return request('POST', route + '/actions', JSON.parse(json));
  if (command === 'benchmark') return request('POST', route + '/benchmark', JSON.parse(json));
  if (['metrics', 'events'].includes(command)) return request('GET', route + '/' + command);
  if (command === 'capture') {
    const options = JSON.parse(json);
    const capture = await request('POST', route + '/diagnostics', options);
    try {
      const deadline = Date.now() + capture.durationSec * 1000 + 4000;
      let result;
      do {
        await new Promise(resolve => setTimeout(resolve, 1000));
        result = await request('GET', route + '/metrics');
        if (result.id !== capture.id) throw new Error('Diagnostic capture was replaced.');
      } while (result.active && Date.now() < deadline);
      return { ...result, events: (await request('GET', route + '/events')).events };
    } finally {
      const current = await request('GET', route + '/metrics').catch(() => null);
      if (current?.active && current.id === capture.id) await request('DELETE', route + '/diagnostics');
    }
  }
  throw new Error('Unknown command.');
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  // Never log HTTP headers, URLs, raw responses or credentials.
  console.error(error.message);
  process.exitCode = 1;
});
