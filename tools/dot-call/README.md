# Local Bubbles call check

Run `npm ci` in this directory with Google Chrome installed.
On macOS use `npm run login` first to sign in manually in ordinary Chrome.
Quit that Chrome instance before running the test. Repeat if login expires.
`npm test` exercises the buttons on a local fixture without ChatGPT.
`npm start` opens a dedicated Chrome profile. Open Bubbles within
ten minutes. The script clicks Start call automatically, uses silent input
and muted output, checks for WebRTC audio traffic, then clicks hang-up and
checks that Start call returned. It closes Chrome on failure too. A real
call may appear in chat history and count toward usage.

The login in ~/.chomirack-dot is sensitive. Keep this directory private.
No Discord session, chat logging or audio recording is required.
A missing WebRTC signal is inconclusive if the site uses a different
transport or creates a connection before the test starts.

Both login and live test open https://chatgpt.com/dots/ directly.
The test uses installed Chrome by default. To reuse full Chromium instead,
set `STREAMBOT_BUNDLED_BROWSER=/usr/bin/chromium` in an environment with
a display. Puppeteer Core does not download a second browser.
