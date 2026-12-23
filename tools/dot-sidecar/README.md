# Dot browser sidecar (experimental)

One long-lived Debian Chromium app window, a private noVNC desktop, and a
two-way virtual audio relay. The main app can run the Discord client as an independent
supervised process. Deploy the browser container separately.
This uses the normal Dots site. Login, human verification, microphone permission
and session expiry are handled interactively. There is no guarantee that
Google or ChatGPT will accept a container browser or preserve its login.

## Docker Hub

The Docker Publish workflow appends `-sidecar` to the main Docker Hub image
name. For example, `yourname/drafty` gives `yourname/drafty-sidecar`.
Both use the same credentials and tag format. Only pushes and PR updates changing non-Markdown files
under `tools/dot-sidecar/` publish this image. Opening a PR compares the
branch with its merge base. Later updates compare just the incoming changes.
Reopening, marking ready and manual workflow runs skip this image.
Qualifying pushes to main publish `latest`, other branches
publish `branch-<branch>` (for example `branch-feature-iptv-share-streaming`),
and pull requests publish `pr-<number>`. Each Dot build publishes
`sha-<short-sha>`. See the Actions summary for exact tags and digests.

To use the published browser image, replace `build: .` in compose.yaml with
`image: YOUR_MAIN_IMAGE-sidecar:latest` using your repository and
desired tag. Keep seccomp.json alongside compose.yaml. Run
`docker compose up -d --pull always` instead of building locally.
The Node Discord adapter runs separately.

## Start on your Docker host

From this directory run `docker compose up -d --build`. For Unraid, extract
the sandbox profile from the updated image on the **host** before creating
the container. Older builds including `sha-1e8cd6b` lack this file and
require both keys as environment variables.

```sh
image=alexchomiak/drafty-sidecar:YOUR_UPDATED_TAG
dir=/mnt/user/appdata/dot-sidecar
mkdir -p "$dir/profile"
chown 1000:1000 "$dir/profile"
chmod 700 "$dir/profile"
docker run --rm --entrypoint cat "$image" /opt/dot/seccomp.json > "$dir/seccomp.json.tmp" &&
  mv "$dir/seccomp.json.tmp" "$dir/seccomp.json"
```

Map that profile folder to `/profile` read/write. Use Extra Parameters
`--shm-size=512m --security-opt seccomp=/mnt/user/appdata/dot-sidecar/seccomp.json`.
For a private desktop bind `127.0.0.1:28787:8787` and forward with
`ssh -N -L 8787:127.0.0.1:28787 user@server`. The main app can still
reach the sidecar on port 8787 over a shared private Docker network.

On first boot the sidecar generates separate random credentials under
`/profile/.dot-private`. They persist with the profile. Retrieve them in a
private terminal. Use your container name or replace `docker exec Drafty-Sidecar`
with `docker compose exec dot` for Compose.

```sh
docker exec Drafty-Sidecar python3 keys.py admin
docker exec Drafty-Sidecar python3 keys.py api
```

Use the first as the Web UI password and copy only the second into the main
container's `DOT_API_KEY`. Optional `DOT_ADMIN_KEY` and `DOT_API_KEY` overrides
must be distinct random values of at least 32 printable ASCII characters.
Removing an override reactivates the corresponding stored key. Protect
this volume and backups as carefully as the signed-in browser session.

The browser runs as uid 1000 with its sandbox on. The included
[Playwright Docker profile](https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json)
allows namespace operations needed for Chromium. On Unraid use the absolute
host path to seccomp.json if required, and persist /profile on a private volume
writable by uid 1000. Never share that directory with stream workers.
Keep one instance per profile. Stop gracefully. Removing the volume loses login.

Open http://127.0.0.1:8787 on the host. For a remote host forward it first
with `ssh -N -L 8787:127.0.0.1:8787 user@server`. Use username **admin** and
DOT_ADMIN_KEY. The desktop grants full browser control. Keep the port private,
never expose plain HTTP over the network and treat the profile like a password.
Use a dedicated browser window for the desktop and close it after setup.
The viewer disconnects after 15 minutes without stopping Chromium.

Sign in and open Bubbles. Grant microphone access to ChatGPT only. Try a
manual call to finish any first-use prompts, then end it manually. The remote
desktop carries video and keyboard/mouse only. Use the relay for sound.
Keep the English UI and only the intended Dot open. The controller checks
for the configured name and unique accessible call buttons on a Dots page.
This is a UI heuristic, not a guaranteed identity check. An active button
does not establish that a voice call connected. If the page changes, inspect
the desktop. Calls you start manually must be ended manually.

## API

Use `Authorization: Bearer <DOT_API_KEY>` over loopback, an isolated Docker
network or TLS. Never expose the API key to a web page. The admin password
also authorizes the dashboard controls. Neither credential goes in a URL.

- GET /api/status returns state, owned and relay.
- POST /api/start and POST /api/end take no body. Wait for the response.
  A 409 means check login, selected Dot, or an existing manual call. A 504
  means inspect the UI before retrying. End disconnects the relay.
- WebSocket /api/audio accepts one bearer-authenticated client during a
  service-started call. Send and receive binary 20 ms frames of 48 kHz
  mono signed 16-bit little-endian PCM (1920 bytes). Input feeds dot_mic,
  return audio comes only from dot_out. Manual UI changes can take a few
  seconds to register. The adapter sends the same random X-Dot-Relay ID on
  start, audio and end. The sidecar attempts to end that call on relay loss
  or if no socket connects in 35 seconds. Check the desktop if controls
  become unavailable. Untagged dashboard calls require manual cleanup.
  The service does not save recordings.

## Optional Discord adapter

On Unraid place both containers on the same user-defined private Docker
network. Use the browser container name and internal port in the main app.
Keep the Web UI port private. Example main container settings follow.

```dotenv
DOT_ENABLED=true
DOT_URL=http://Drafty-Sidecar:8787
DOT_API_KEY=<sidecar API key>
DOT_OWNER_ID=<your Discord user ID>
DOT_GUILD_ID=<server ID>
DOT_BOT_TOKEN=<dedicated application bot token>
DOT_DISCORD_USER_ID=<optional bot user ID for OAuth MCP leave>
```

Use MODE=bot or MODE=all. The adapter is disabled by default. For standalone
development run `node tools/dot-sidecar/discord.cjs` with the same settings
from the repo root with dependencies installed and Node 22.23+ or 24.
Do not run two adapters with the same token. Use a separate **Discord bot** with Connect, Speak, View
Channel and application commands in the server. Keep its token out of the
browser container. Only the configured owner can use /bubbles-join and
/bubbles-leave. The adapter subscribes only to that user's audio. Others
can hear replies, and sounds picked up by the owner's mic can reach Dot.
Use a private voice channel for private conversations. A Discord disconnect
or owner changing channels requests hang-up. Existing MCP leave requires
separate configuration and has not been live-tested with this adapter.

## Owner chat mentions

The supervised adapter accepts an explicit mention from DOT_OWNER_ID in DOT_GUILD_ID.
It submits only the question and reply instructions via bearer-authenticated POST /api/chat.
The desktop must be closed and the editor empty, with no call in progress. The sidecar
uses its own X clipboard and returns a submission receipt. It does not scrape replies.
The model needs access to Discord MCP and must call send-message with the supplied
channelId and replyToMessageId within five minutes. A reply ID can only be used once
in its original channel. Ordinary send-message posts can omit the ID. Replies are
public. Consider what the signed-in Dot knows before using it in a shared channel.

## Local checks

Run `node --test tools/dot-sidecar/discord.test.cjs` from the project root.
For the container fixture use `sh check.sh` here. The fixture uses a local
HTML page instead of ChatGPT, generates synthetic tones, and never mounts
your login volume. Live ChatGPT and Discord behavior require a separate test.
