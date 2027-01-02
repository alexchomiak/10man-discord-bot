'use strict';
const { setTimeout: delay } = require('node:timers/promises');

function control(kind, test) {
  if (!test && location.origin !== 'https://chatgpt.com') return false;
  const visible = el => el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const buttons = [...document.querySelectorAll('button,[role=button]')].filter(visible);
  const names = { start: /^start call$/i, end: /^(end call|hang up|disconnect call|leave call)$/i };
  const matches = type => buttons.filter(el => [el.title, el.ariaLabel, el.innerText].some(s => names[type].test(s?.trim())));
  if (kind === 'idle') return matches('start').length === 1 && !matches('end').length;
  const found = matches(kind);
  return found.length === 1 ? found[0] : false;
}

module.exports = async function cycle(page, test) {
  if (test) await page.setContent(`<h1>Bubbles</h1><button aria-label="Start call"></button>
    <script>
      let count = 0;
      const button = document.querySelector('button');
      button.onclick = () => {
        count++;
        button.ariaLabel = count === 1 ? 'End call' : 'Start call';
      };
    </script>`);
  if (test) await page.evaluate(() => {
    const peers = [new RTCPeerConnection(), new RTCPeerConnection()];
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const output = audio.createMediaStreamDestination();
    tone.connect(output);
    tone.start();
    const [a, b] = peers;
    for (const pc of peers) {
      pc.addTrack(output.stream.getAudioTracks()[0], output.stream);
      pc.onicecandidate = ({ candidate }) => {
        if (candidate) (pc === a ? b : a).addIceCandidate(candidate);
      };
    }
    document.querySelector('button').addEventListener('click', async () => {
      if (count === 2) {
        peers.forEach(pc => pc.close());
        await audio.close();
        return;
      }
      await audio.resume();
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
    });
    window.dotAudioConnected = async () => {
      for (const pc of peers) {
        const stats = [...(await pc.getStats()).values()];
        if (!stats.some(s => s.type === 'inbound-rtp' && s.kind === 'audio' && s.bytesReceived > 0)) return false;
      }
      return true;
    };
    window.dotClosed = () => peers.every(pc => pc.connectionState === 'closed');
  });
  const wait = kind => page.waitForFunction(control, { polling: 200, timeout: 20000 }, kind, test);
  await wait('idle');
  const start = await wait('start');
  if (!await page.evaluate(() => document.body.innerText.split('\n').some(s => s.trim() === 'Bubbles'))) {
    throw Error('Bubbles not visible. Refusing to start.');
  }
  await start.asElement().click();
  console.log('Clicked Start call.');
  await wait('end');
  console.log('Hang-up control appeared.');
  let audio = false;
  try {
    {
      await page.waitForFunction(() => window.dotAudioConnected?.(), { timeout: 16000, polling: 400 });
      console.log('Connected WebRTC audio traffic verified.');
      audio = true;
    }
    await delay(test ? 100 : 3000);
  } catch {
    console.warn('Could not verify WebRTC audio. Attempting hang-up.');
  }
  const end = await wait('end');
  await end.asElement().click();
  console.log('Clicked hang-up.');
  await wait('idle');
  if (test && !await page.evaluate(() => count === 2 && window.dotClosed())) throw Error('Unexpected click count');
  console.log('Start call restored. Call UI returned to idle.');
  if (!audio) throw Error('UI cycle completed, audio connection unconfirmed.');
};

module.exports.observe = async function observe(page) {
  // Check Chrome's audio transport counters only. Never read call content.
  await page.evaluateOnNewDocument(() => {
    if (location.origin !== 'https://chatgpt.com') return;
    const peers = new Set();
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(target, args, ctor) {
        const pc = Reflect.construct(target, args, ctor);
        peers.add(pc);
        return pc;
      }
    });
    window.dotAudioConnected = async () => {
      for (const pc of peers) {
        if (pc.connectionState !== 'connected') continue;
        for (const stat of (await pc.getStats()).values()) {
          if (stat.kind === 'audio' && (stat.bytesSent > 0 || stat.bytesReceived > 0)) return true;
        }
      }
      return false;
    };
  });
};
