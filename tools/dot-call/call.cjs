'use strict';
const puppeteer = require('puppeteer-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = process.argv.includes('--test');
const origin = 'https://chatgpt.com';
const dotsUrl = origin + '/dots/';
const profile = test ? fs.mkdtempSync(path.join(os.tmpdir(), 'dot-test-'))
  : path.join(os.homedir(), '.chomirack-dot');
fs.mkdirSync(profile, { recursive: true, mode: 0o700 });

if (process.argv.includes('--login')) {
  if (test || process.platform !== 'darwin') throw Error('Run npm run login separately on macOS.');
  require('node:child_process').execFileSync('open', [
    '-na', 'Google Chrome', '--args', '--user-data-dir=' + profile, dotsUrl
  ]);
  console.log('Sign in manually. Quit this Chrome instance before running npm start.');
  process.exit(0);
}

// PCM silence replaces Chrome's default fake microphone beep.
const wav = Buffer.alloc(44 + 96000);
wav.write('RIFF');
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(48000, 24);
wav.writeUInt32LE(96000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);
const silence = path.join(profile, 'silent.wav');
fs.writeFileSync(silence, wav);

async function main() {
  const executablePath = process.env.STREAMBOT_BUNDLED_BROWSER;
  if (!test && executablePath?.endsWith('chromium-headless-shell')) {
    throw Error('Use full Chromium for the visible Dot test.');
  }
  const browser = await puppeteer.launch({
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    headless: test, userDataDir: profile, pipe: true,
    // Reopen the manual login profile with Chrome's normal OS credential store.
    ignoreDefaultArgs: test ? [] : ['--use-mock-keychain', '--password-store=basic'],
    defaultViewport: null,
    args: ['--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + silence, '--mute-audio']
  });
  try {
    const page = await browser.newPage();
    if (!test) {
      await browser.defaultBrowserContext().overridePermissions(origin, ['microphone']);
      await require('./cycle.cjs').observe(page);
      await page.goto(dotsUrl, { waitUntil: 'domcontentloaded' });
      console.log('Complete any verification manually. Waiting up to five minutes for Bubbles.');
      await page.waitForFunction(() => location.origin === 'https://chatgpt.com' && location.pathname.startsWith('/dots') &&
        document.body.innerText.split('\n').some(line => line.trim() === 'Bubbles'),
        { timeout: 300000, polling: 750 });
    }
    await require('./cycle.cjs')(page, test);
  } finally {
    await browser.close();
    if (test) fs.rmSync(profile, { recursive: true, force: true });
  }
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
