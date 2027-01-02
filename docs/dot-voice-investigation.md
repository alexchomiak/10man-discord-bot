# Bubbles voice bridge — paused

The goal is to talk to the existing ChatGPT Dot named Bubbles from Discord, preserving its conversations, connected tools and native usage accounting. A separate Realtime API assistant would not automatically inherit those. We did not verify how Pro accounts meter Dot calls.

## What worked locally

- The [Puppeteer MVP](../tools/dot-call/README.md) opens [Dots](https://chatgpt.com/dots/) directly. On macOS, run `npm ci` in `tools/dot-call`, then `npm run login` for manual login in regular Chrome. Quit that instance before `npm start`. The dedicated profile at `~/.chomirack-dot` contains sensitive login data. Never commit or export it.
- Google rejected sign-in in the automated window. Puppeteer also used a mock macOS keychain by default. After removing the mock keychain and basic password store defaults, Chrome successfully reopened the signed-in profile once.
- One real test clicked Start call, saw the hang-up control, clicked it and saw Start call return. **Live audio was never verified.** The first WebRTC observer may have attached too late. A subsequent attempt with earlier observation hit Cloudflare verification. The last retry timed out.
- `npm test` passed in a disposable Chrome profile with synthetic audio packets flowing both ways between two local WebRTC peers and both connections closing. This does not establish Discord or Bubbles audio. The live smoke test uses a silent microphone and muted output and can create call history.
- The local MCP change adds an OAuth-only `discord-control` command `leave` with no arguments when `DOT_DISCORD_USER_ID` is set. It disconnects that dedicated account in the home guild, requires Move Members, and leaves stream workers alone. It cannot yet hang up a browser call. MCP tests passed with mocks.

## If we resume

First verify real audio and clean hang-up in two successive Bubbles calls in the same browser tab. Keep the browser running between calls and allow manual verification when prompted. The MVP currently closes Chrome after each run. There is no confirmed public interface for calling an existing Dot directly.

Only then wire a dedicated Discord account outside the worker pool. Gate activation on the owner's Discord ID and subscribe only to that ID with [VoiceReceiver.subscribe](https://discordjs.dev/docs/packages/voice/main/VoiceReceiver%3AClass). Route decoded audio to a browser microphone and return Bubbles audio to Discord. Other participants can hear replies and physical microphone bleed is possible. Stop both directions and end the browser call on leave, owner departure or failure. The audio bridge and dashboard setup are unbuilt.

## Container tradeoffs

APT estimated incremental amd64 installed sizes of 317 MB for headless shell, 496 MB for full Debian Chromium and 579 MB for Google Chrome. These are package estimates before desktop dependencies, not final image sizes. The local Dockerfile defaults to headless shell. Build with `--build-arg BROWSER_PACKAGE=chromium` for one full executable shared by Playwright and Puppeteer Core with isolated profiles. The full image and Linux login remain unverified.

A visible setup window would require full Chromium on a virtual display. Consider a temporary admin-only noVNC view with short-lived access over the existing dashboard, no exposed VNC port and a private persistent profile on the data volume. Never share the authenticated profile with stream lookups.

## References

- [GPTVoice Discord](https://github.com/mutedvector/gptvoice-discord) documents persistent browser profiles and manual verification. Its [media bridge](https://github.com/mutedvector/gptvoice-discord/blob/main/src/browser/media-bridge.js) uses AudioWorklets and WebSockets. Standard ChatGPT Voice compatibility does not establish Dot support.
- [Dots Bridge](https://github.com/uezo/dots-bridge) supports messaging via MCP events. [ChatGPT Voice Bridge](https://github.com/jwoglom/chatgpt-voice-bridge) demonstrates virtual audio routing with PulseAudio.
- [OpenAI Dot help](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) and [Puppeteer installation](https://pptr.dev/guides/installation).
