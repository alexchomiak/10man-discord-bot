'use strict';
const puppeteer = require('puppeteer-core');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

async function main() {
  const test = process.argv.includes('--test');
  const browser = await puppeteer.launch({
    channel: 'chrome', headless: test, pipe: true, defaultViewport: null,
    userDataDir: test ? undefined : path.join(os.homedir(), '.chomirack-dot'),
    ignoreDefaultArgs: test ? [] : ['--use-mock-keychain', '--password-store=basic'],
    args: test ? ['--mute-audio'] : []
  });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(fixture => {
      if (!fixture && location.origin !== 'https://chatgpt.com') return;
      const peers = new Set();
      window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
        construct(target, args, ctor) {
          const peer = Reflect.construct(target, args, ctor);
          peers.add(peer);
          return peer;
        }
      });
      window.dotVoiceStats = async () => Promise.all([...peers].map(async peer => {
        const audio = [];
        if (peer.connectionState !== 'closed') {
          const stats = await peer.getStats();
          for (const stat of stats.values()) {
            if (stat.kind !== 'audio' || !['inbound-rtp','outbound-rtp'].includes(stat.type)) continue;
            const codec = stats.get(stat.codecId);
            audio.push({ direction: stat.type, codec: codec?.mimeType, clockHz: codec?.clockRate,
              channels: codec?.channels, packets: stat.packetsSent ?? stat.packetsReceived,
              bytes: stat.bytesSent ?? stat.bytesReceived, lost: stat.packetsLost, jitter: stat.jitter });
          }
        }
        return { state: peer.connectionState, audio };
      }));
    }, test);
    await page.bringToFront(); await page.goto(test ? 'data:text/html,<title>Test</title>' : 'https://chatgpt.com/dots/', {waitUntil:'domcontentloaded'});
    if (test) await page.evaluate(async () => {
      const a = new RTCPeerConnection(), b = new RTCPeerConnection();
      const ctx = new AudioContext(), out = ctx.createMediaStreamDestination();
      const tone = ctx.createOscillator(); tone.connect(out); tone.start(); await ctx.resume();
      a.addTrack(out.stream.getAudioTracks()[0]);
      a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
      b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
    });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dot-rtc-'));
    const file = path.join(dir, 'stats.jsonl');
    console.log('Monitoring WebRTC for up to 15 minutes. Stats:', file);
    const start = Date.now();
    let seen = false, idle = 0;
    while (browser.connected && !page.isClosed() && Date.now() - start < (test ? 10000 : 900000)) {
      const rows = [];
      for (const frame of page.frames()) {
        const data = await frame.evaluate(() => window.dotVoiceStats?.()).catch(() => null);
        if (Array.isArray(data)) rows.push(...data);
      }
      if (rows.length) {
        const line = JSON.stringify({ ms: Date.now() - start, peers: rows });
        await fs.appendFile(file, line + '\n', { mode: 0o600 });
        if (!seen) console.log('Peer connection detected.');
        seen = true;
        if (test && rows.some(p => p.audio.some(a => a.direction === 'inbound-rtp' && a.packets > 0))) {
          console.log('Synthetic audio packet counters verified.');
          return;
        }
      }
      idle = seen && rows.every(p => ['failed','closed'].includes(p.state)) ? idle + 1 : 0;
      if (test && idle >= 6) break;
      await delay(500);
    }
    if (test) throw Error('No test packets detected');
    console.log(seen ? 'Monitoring complete.' : 'No WebRTC peer observed.');
  } finally {
    await browser.close();
  }
}
main().catch(err => { console.error(err.name); console.error('Monitor could not complete. Check the Chrome profile and page.'); process.exitCode = 1; });
