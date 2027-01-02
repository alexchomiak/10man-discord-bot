# CS2 Team Draft Discord Bot

A Discord bot that runs a random-captain team draft from a voice channel, creates private temporary team voice channels, moves players automatically, and cleans up channels/roles when everyone leaves.

## Features

- `/team-draft` slash command
- `/team-draft players:<optional even number> captain1:<@user> captain2:<@user> draft_type:<snake|regular>` to set total drafted players, manually pick captains, and choose draft order (default `snake`; captains must be in same voice channel)
- `/team-draft-mock players:<even number> [spawn_voice:true|false] [broadcast:true|false] [draft_type:snake|regular]` for solo testing with fake users; it simulates picks with voice narration timing, switches to `final_countdown.mp3`, and posts a **Start Mock Match** button that plays `fight.mp3`/TTS, optionally creates/moves you to mock voice, then disconnects audio
- `/link alias:<name> url:<steam profile>` to store an alias → Steam profile mapping and cache the player Premier rating
- `/unlink alias:<name>` to remove a stored alias mapping
- `/get-info alias:<name>` to inspect the stored DB record for an alias from Discord
- `/refresh alias:<name>` to refresh one linked player’s Leetify Premier metadata
- `/refresh-voice` to refresh linked players in your current voice channel before starting a match
- `/leaderboard` to create or update the one maintained ratings leaderboard message for the server
- `/refresh-leaderboard` to refresh the existing maintained leaderboard after linking or refreshing players
- `/draft-status` to inspect active draft/mock resources
- `/draft-cancel` to cancel active draft and cleanup resources
- `/draft-cleanup` to force cleanup resources if something gets stuck
- `/return-to-voice` to move drafted players back to original draft voice channel and cleanup draft resources
- `/build-version` to show the running build commit hash/version
- `/test-lobby-music` to join your voice channel and test draft lobby music
- `/test-tts message:<text>` to test voice text-to-speech in the current voice channel
- `/announce alias:<@user> filename:<file.mp3>` to save a voice-join announcement MP3 for a user; announcements are skipped while a draft is active and rate-limited after voice leaves
- `/remove-announcement alias:<@user>` to delete a saved voice-join announcement so the user no longer triggers one
- `/reset-announce-timer alias:<@user>` to clear a saved announcement cooldown for testing the next fresh voice join
- `/audio-status` to show the current voice connection state, queued speech duration, and `@discordjs/voice` dependency report
- Both commands are server-only (not available in DMs)
- `/team-draft` updates are broadcast in the channel message for everyone; mock defaults to broadcast too
- Dynamic team size from current voice member count (must be even)
  - 8 players => 4v4
  - 10 players => 5v5
- Random captain assignment
- Snake draft pick flow by default, with an optional regular alternating draft order
- Draft pick updates are collected in the draft embed history instead of separate chat messages; back-to-back snake picks by the same captain are combined into one voice announcement
- Draft completion keeps **Start** (green button) and **Cancel** (red button) on the main draft embed to create/move players or abort
- Private temporary voice channels per team using temporary roles
- Automatic cleanup when team channels empty
- Optional daily CS2 notification message at configurable CST/CDT time (default 6:00 PM) with Interested / Not Interested / Subscribe / Unsubscribe buttons
- Optional draft lobby music from `/app/data/lobby.mp3` plus voice TTS pick announcements during drafts
  - Clicking Interested also auto-adds the notification role if missing

## Requirements

- Node.js 20+
- The bundled Docker image installs `opusscript` plus `@noble/ciphers` and uses `@discordjs/voice` 0.19+ so modern Discord voice gateway/DAVE encryption handshakes are supported.
- Discord bot with these permissions:
  - Manage Roles
  - Manage Channels
  - Move Members
  - Connect / View Channels
- Discord install scopes/permissions:
  - Guild Install should include `bot` and `applications.commands`.
  - Administrator is sufficient for channel permissions, but you can also explicitly grant Manage Roles, Manage Channels, Move Members, Connect, View Channels, and Speak.
- Discord intent requirements:
  - The code requests `GuildVoiceStates`; this is required for Discord voice connections and is not replaced by Administrator permissions.
  - Enable **Server Members Intent** in Discord Developer Portal for draft player/member lookup.

## Environment Variables

Copy `.env.example` to `.env`:

- `DISCORD_TOKEN` (required)
- `DISCORD_GUILD_ID` (optional, recommended for fast slash command registration; supports comma-separated guild IDs)
- `KEEP_GLOBAL_COMMANDS` (optional, default `false`; set `true` only if you intentionally want both global and guild commands)
- `TEAM_CATEGORY_ID` (optional category ID for team channels)
- `TEAM_NAMES` (optional comma-separated random team voice names, e.g. `Musty Mango,Dusty Devils,Blueball Warriors`)
- `MIN_PLAYERS` (optional, default `4`)
- `NOTIFICATION_CHANNEL_ID` (optional channel ID for daily queue notification message)
- `NOTIFICATION_ROLE_ID` (optional role ID to mention and manage via subscribe buttons)
- `NOTIFICATION_TIME_CST` (optional, default `18:00`; daily post time in America/Chicago timezone)
- `SQLITE_PATH` (optional, default `/app/data/bot.db`; persisted notification/player-link/announcement SQLite database file)
- `STEAM_WEB_API_KEY` (optional unless linking `steamcommunity.com/id/...` vanity URLs; used with Steam ResolveVanityURL)
- `LEETIFY_API_KEY` (optional; public Leetify profile refreshes work without it, but if set it is sent as the documented `Authorization`/`_leetify_key` header value)
- `LEETIFY_API_BASE` (optional, default `https://api-public.cs-prod.leetify.com`; override only if Leetify changes the public API host)
- `LEETIFY_LEGACY_API_BASE` (optional, default `https://api.cs-prod.leetify.com`; fallback host for `/api/profile/id/<SteamID64>` when the public profile endpoint returns 404)
- `RATING_REFRESH_INTERVAL_HOURS` (optional, default `24`; scheduled refresh interval for every linked player’s cached Premier rating)
- `ANNOUNCEMENT_AUDIO_DIRECTORY` (optional, defaults to the directory containing `LOBBY_MUSIC_PATH`; stores MP3 files referenced by `/announce`)
- `ANNOUNCEMENT_COOLDOWN_MS` (optional, default `600000`; minimum time after a mapped user leaves voice before another join announcement may play)
- `BUILD_VERSION` (optional, default `dev`; set automatically in Docker CI to commit SHA)
- `BUILD_DATE` (optional, default `unknown`; set automatically in Docker CI to commit date)
- `LOBBY_MUSIC_PATH` (optional, default `/app/data/lobby.mp3`; MP3 file for draft lobby music)
- `LOBBY_MUSIC_VOLUME` (optional, default `0.35`; normal music volume. Accepts ratios like `0.25`, percentages like `25%`, or whole-number percentages like `25`.)
- `TTS_MUSIC_DUCK_VOLUME` (optional, default `0.12`; temporary music volume while TTS is speaking. Accepts the same formats as `LOBBY_MUSIC_VOLUME`.)
- `AUDIO_DEBUG` (optional, default `false`; set `true` for extra verbose voice/TTS diagnostics including HTTP and ffmpeg byte counts)
- `VOICE_SELF_DEAF` (optional, default `false`; set `true` if you want the bot to join self-deafened like many music bots)
- `GOOGLE_TTS_LANG` (optional, default `en`; Google Translate TTS language/accent code such as `en`, `en-GB`, `en-AU`, `es`, `fr`, `de`, or `ja`)
- `GOOGLE_TTS_SLOW` (optional, default `false`; set `true` for slower speech)
- `GOOGLE_TTS_HOST` (optional, default `https://translate.google.com`; override for regional Translate hosts such as `https://translate.google.com.cn`)
- `AUDIO_BUFFER_MS` (optional, default `500`; lobby-music PCM prebuffer to smooth jitter; increase to `1000` if music sputters)
- `AUDIO_QUEUE_MAX_MS` (optional, default `5000`; max decoded lobby-music PCM queued in memory)

Notification scheduler is restart-safe: on startup, if today's daily message already exists, the bot reuses it and schedules the next run instead of reposting immediately.
When the daily message rolls over, previous-day message metadata and interested rows are removed from SQLite (no unbounded growth).


## Player links and Premier ratings

Use `/link alias:<name> url:<steam profile>` to store a local mapping in SQLite. The URL can be a `steamcommunity.com/profiles/<SteamID64>` URL or a `steamcommunity.com/id/<vanity>` URL. Vanity URLs require `STEAM_WEB_API_KEY` so the bot can call Steam `ResolveVanityURL`; direct SteamID64 profile URLs do not.

Linking and refresh jobs call Leetify’s public `/v3/profile?steam64_id=<SteamID64>` endpoint first. If that returns 404, they fall back to `/api/profile/id/<SteamID64>` on `LEETIFY_LEGACY_API_BASE`; the fallback maps the first `games[]` item with `skillLevel` to the current Premier rating and stores that game separately. Both formats cache the player’s Premier rating plus normalized `ranks`, `rating`, and `stats` metadata when available. Linked players with a cached Premier rating render in draft dropdowns as `alias (11300)` style labels; unlinked players or players without a rating render normally.

Rating refreshes happen in two ways:

- Scheduled refresh: every `RATING_REFRESH_INTERVAL_HOURS` hours, the bot refreshes every linked player in the SQLite DB.
- Manual alias refresh: `/refresh alias:<name>` refreshes one linked player and returns the updated DB fields.
- Manual voice refresh: `/refresh-voice` refreshes linked players currently in your voice call, useful immediately before starting a match.
- Draft refresh: `/team-draft refresh_ratings:true` refreshes linked players currently in the voice call before the draft message is posted. This defaults to false to avoid surprising Leetify rate-limit usage. Refreshes are concurrency-limited to 3 in-flight API calls.

Use `/leaderboard` to post the server leaderboard in the current channel. Only one leaderboard is tracked per guild; rerunning the command updates the existing tracked message when possible. Use `/refresh-leaderboard` to force-refresh the existing message after linking or refreshing players. The leaderboard displays player names, Premier ratings, and Leetify ratings; it sorts by Premier rating first and cached Leetify rating second, and updates after each scheduled all-player rating refresh. Legacy Leetify payloads read `recentGameRatings.leetify` directly and scale it into the displayed Leetify rating, so players without Premier can still show a Leetify rating when available.

Inspect a stored mapping with `/get-info alias:<name>`, which returns the DB fields plus cached Leetify source, ranks/rating/stats, and latest Premier game Discord-side for quick verification. Remove a mapping with `/unlink alias:<name>`.

## Invite the Bot User to Your Server

If you only installed the **application command integration**, Discord can show just the app without a bot user in member list.
You must invite with the **bot** scope as well.

In Discord Developer Portal → OAuth2 → URL Generator:

- Scopes:
  - `bot`
  - `applications.commands`
- Bot permissions:
  - Manage Roles
  - Manage Channels
  - Move Members
  - Connect
  - View Channels

Then open the generated URL and add the bot to your server.

## Local Run

```bash
npm install
cp .env.example .env
# edit .env
npm start
```

## Docker (Unraid Friendly)

Build image:

```bash
docker build -t cs2-team-draft-bot:latest .
```

For a code-only change, build with `docker build --progress=plain -t cs2-team-draft-bot:latest .` to see that the dependency, dashboard, and OS package steps are cached. The build needs the same Docker builder and cache as the previous build; GitHub Actions shares its build cache between runs. Check the final local size with `docker image inspect cs2-team-draft-bot:latest --format '{{.Size}}'` (bytes).

Run container:

```bash
docker run -d \
  --name cs2-team-draft-bot \
  --restart unless-stopped \
  -v /path/on/host/10man-bot-data:/app/data \
  --env-file /path/to/.env \
  cs2-team-draft-bot:latest
```

SQLite file location in container: `/app/data/bot.db` (or your custom `SQLITE_PATH`). The Docker entrypoint fixes ownership of `/app/data` before dropping to the non-root `node` user, so bind mounts/named volumes should remain writable by SQLite.

Draft lobby music file location in container: `/app/data/lobby.mp3` (or your custom `LOBBY_MUSIC_PATH`). If the file is missing, the bot still joins voice and uses TTS pick announcements without music. Put `final_countdown.mp3` and `fight.mp3` in the same directory as `lobby.mp3` to enable the post-draft and start-match music cues; all three tracks obey `LOBBY_MUSIC_VOLUME`, and automatically duck to `TTS_MUSIC_DUCK_VOLUME` while TTS is speaking. If `fight.mp3` is missing, the bot falls back to TTS saying `fight! fight! fight!`. `/announce` files also default to this same directory unless `ANNOUNCEMENT_AUDIO_DIRECTORY` is set. The Docker image includes FFmpeg and the `opusscript` Opus encoder dependency needed for Discord voice playback, so `/test-lobby-music`, `/test-tts`, and announcement playback need no host FFmpeg or Opus setup.


## Audio smoothness tuning

The bot mixes raw PCM audio before handing it to Discord voice. Lobby, final-countdown, and fight music default to 35% volume (`LOBBY_MUSIC_VOLUME=0.35`) and duck to 12% volume (`TTS_MUSIC_DUCK_VOLUME=0.12`) while TTS is speaking. Music and TTS use the system `ffmpeg` binary (or `FFMPEG_PATH` if set). For lobby music, it throttles ffmpeg with `-re`, prebuffers decoded PCM before releasing music frames, respects stream backpressure, and caps the decoded music queue to avoid unbounded memory/GC spikes. If music still sputters, try increasing `AUDIO_BUFFER_MS` to `1000` or `1500`; this adds startup latency but gives the mixer more room to absorb host or event-loop jitter.

## Google TTS voice/language options

This bot currently uses the unofficial `google-tts-api` package, which wraps Google Translate TTS. That package does **not** expose named voices like `en-US-Wavenet-D`; it only supports language/accent selection through `lang`, a `slow` speed toggle, and a Translate `host` override. Use `GOOGLE_TTS_LANG` to change the voice/accent. Common examples:

- English/default: `GOOGLE_TTS_LANG=en`
- British English: `GOOGLE_TTS_LANG=en-GB`
- Australian English: `GOOGLE_TTS_LANG=en-AU`
- Spanish: `GOOGLE_TTS_LANG=es`
- French: `GOOGLE_TTS_LANG=fr`
- German: `GOOGLE_TTS_LANG=de`
- Japanese: `GOOGLE_TTS_LANG=ja`

For a larger list, use Google Cloud's language-code docs as a reference for BCP-47 language tags. Not every Cloud TTS named voice is available through Google Translate TTS; if you want named Google voices (Standard/WaveNet/Neural2/Studio), this bot would need to switch from `google-tts-api` to the paid Google Cloud Text-to-Speech API.

## GitHub Action: Build + Push to Docker Hub

A workflow is included at `.github/workflows/docker-publish.yml` and runs on every branch push, every pull request update, and manual `workflow_dispatch` runs. Running on branch pushes is intentional: newly added workflows may not appear for an already-open PR until another push happens or until the workflow exists on the base branch, so the branch-push trigger still publishes an image you can test immediately.

Set these GitHub repo secrets:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN` (Docker Hub access token)
- `DOCKERHUB_IMAGE_NAME` (optional, e.g. `yourname/10man-discord-bot`; defaults to `DOCKERHUB_USERNAME/10man-discord-bot`)

Published tags:

- Pushes to `main`: `latest` and `sha-<short-commit>`.
- Pushes to other branches: `branch-<branch-name>` and `sha-<short-commit>`.
- Pull requests: `pr-<number>` and `sha-<short-commit>`.
- Manual runs: `sha-<short-commit>`.

For PR testing, push your branch and wait for the **Docker Publish** workflow to finish. If the `pull_request` event runs, the workflow writes the pushed image tags to the job summary and posts/updates a PR comment with the exact Docker image tags you can run on your server. If GitHub does not show a PR run yet, use the branch image tag from the branch-push run instead (for example, `branch-work`). Example:

```bash
docker pull yourname/10man-discord-bot:pr-123
# Or, if only the branch-push run appears:
# docker pull yourname/10man-discord-bot:branch-work

docker run -d \
  --name cs2-team-draft-bot-pr-123 \
  --restart unless-stopped \
  -v /path/on/host/10man-bot-data:/app/data \
  --env-file /path/to/.env \
  yourname/10man-discord-bot:pr-123
# Or use your branch tag, e.g. yourname/10man-discord-bot:branch-work
```

### Suggested Unraid container settings

- Repository: image you build/push
- Network type: bridge
- Restart policy: unless-stopped
- Variables:
  - `DISCORD_TOKEN`
  - `DISCORD_GUILD_ID` (optional)
  - `TEAM_CATEGORY_ID` (optional)
  - `TEAM_NAMES` (optional)
  - `MIN_PLAYERS` (optional)
  - `LOBBY_MUSIC_PATH` (optional)

## Notes

- If a draft is active in a guild, additional `/team-draft` calls are blocked.
- Bot ignores bot accounts when counting eligible players.
- Team channels are intentionally hidden cross-team.
- Mock drafts can optionally create a temporary private voice test channel and move you there (`spawn_voice`, default `true`).

## Streaming selfbot (Mode B)

This image ships the CS2 app bot (`src/index.js`) and one or more TV streaming workers (`src/streambot/index.js`) in one container. Switch or run both via the `MODE` env var (see `run.sh`):

- `MODE=bot` (or unset) — run the CS2 real-bot only. Legacy behavior, unchanged.
- `MODE=streambot` — run the streaming worker supervisor only. Requires one Discord **user** token per worker and a `libzmq`-capable `ffmpeg` on the container's `$PATH`.
- `MODE=all` — run the app bot and streaming workers concurrently.

The launcher supervises the CS app bot and each streaming worker independently. A crashed or unresponsive process restarts with bounded backoff without stopping its siblings; a deliberate container stop shuts them all down. Keep a Docker restart policy such as `--restart unless-stopped` for recovery if the launcher or container itself exits.

The app bot accepts `/stream` and `/player`, then sends authenticated WebSocket commands to the selected worker. Workers initiate the connection, so workers in the same container need no extra published port. Set one shared `STREAM_BROKER_SECRET`; the local broker URL defaults to `ws://127.0.0.1:8090`.

#### Discord control channels

On the main app bot, choose where to put the Components V2 players.

- **One text channel per bot** — Set `STREAM_CONTROL_CATEGORY_ID` to a Discord category ID. Give the app bot **Manage Channels** on that category. It creates channels such as `#bot-one` and `#bot-two` under the category as workers connect. You can rename them. Keep the generated topic so the app can identify each worker after a restart. Category mode takes precedence over `STREAM_CONTROL_CHANNEL_ID` and leaves existing threads in place with their controls inactive.
- **One thread per bot** — Leave the category ID empty and set `STREAM_CONTROL_CHANNEL_ID` to a private text channel ID. Give the bot **Create Public Threads** and **Send Messages in Threads**. Existing player messages become compact links once the new player is ready. The bot reuses threads on restart and reopens archived threads unless locked.

In category mode, Discord controls visibility. New channels inherit category permissions and the bot leaves manual channel overrides alone. Anyone who can see a panel can see its public web controller link. Set `STREAM_CONTROL_ROLE_ID` to restrict Discord controls to that role. Without it, anyone who can see the panel can use the controls, subject to `STREAM_ALLOWED_USER_IDS` and voice access checks.

Thread mode still requires an explicit **View Channel** denial for @everyone and a grant for exactly one role on the parent channel. The app bot can have its own member override. In either mode, give the bot View Channel, Read Message History, Send Messages and optionally Attach Files for cached artwork.

Private feedback clears after 8 seconds, canceled prompts after 2 seconds, unanswered confirmations after 2 minutes and queue editors 5 minutes after opening. Cleanup is best effort and timers do not survive bot restarts.

Cards reuse existing messages after restart, show the next five items, and update from broker snapshots. Pick a voice channel to join or switch. The channel must be in this server and accessible to both the worker and the member, within the worker’s configured server list. Workers active elsewhere are unavailable here. **Play** starts a link and **+ Add** queues another. **Queue** opens a private, paginated editor with Move to top, Up, Down and Remove. Mode changes and disconnects require confirmation. Music sends audio through voice and shows a visualizer, while Video sends audio with Go Live. Rich Presence follows the mode.

For **Open Web Controller**, configure the public dashboard and use the same `STREAM_DASHBOARD_BASE_URL` and `STREAM_DASHBOARD_RANDOM_CODES` settings on the app and workers. This link appears while connected and grants ordinary public player access to anyone who receives it. The channel role check applies to Discord interactions only.

The optional React control room runs in the CS app bot process when `STREAM_BROKER_SECRET` and `STREAM_DASHBOARD_PASSWORD` are set. The password is case-sensitive. `STREAM_DASHBOARD_TOKEN` remains supported as a legacy password when `STREAM_DASHBOARD_PASSWORD` is unset. `SECRET_QUESTION` and `SECRET_ANSWER` no longer enable dashboard access. Publish `-p 8082:8082` (or your chosen `STREAM_DASHBOARD_PORT`) and open `http://<server>:8082`. After signing in, you can see all configured workers, current media, queue, voice channels, and playback stats. You can play, pause, seek, stop, drag queued videos to reorder, join or switch voice channels, and change a worker's name. Name changes try the account's global display name, then fall back to a server nickname through the CS bot. Use HTTPS when accessing it outside a trusted LAN. The dashboard is disabled when neither password setting is set.

Set `STREAM_DASHBOARD_SERVER_IDS=123456789012345678,234567890123456789` on the main bot and all stream workers to populate channels from those servers. Leave it empty to discover all servers each worker has joined. Each worker reports its own voice and stage channels with effective View Channel and Connect permissions, including channel permission overwrites; the CS app bot does not need to belong to those servers. The admin picker groups channels by server and searches their names. Discovery runs at worker startup and reconnect. Discord voice channel changes refresh the worker’s cached list, including when a new public party opens. The picker can also refresh discovery manually. Ordinary dashboard polling does not fetch Discord channels.

`STREAM_DASHBOARD_CHANNEL_IDS` and `STREAM_DASHBOARD_EXTERNAL_CHANNELS` are deprecated and no longer populate or filter these pickers. Migrate channel IDs or `server_id:channel_id` pairs to a CSV of server IDs. The allowlist controls populated choices; manual channel IDs still work subject to the worker's Discord permissions. Channel discovery is admin-only and never appears on public player pages. Channel occupant avatars and names come from cached Discord voice states and members, with no per-member REST calls. Voice-state notifications are coalesced into one cached update per second; up to eight avatars per channel and 256 across each worker’s channel list keep payloads bounded, while occupant counts retain the full cached total. New worker processes default to **Content Snapshot Preview (Every 1 Minute)**. The admin preview switches are mutually exclusive: Content Aware Image Preview uses programme/source artwork with snapshots as fallback; Content Snapshot Preview (Every 1 Minute) skips artwork and uses live snapshots. Turning both switches off uses the optional worker QR preview (`STREAM_DASHBOARD_BASE_URL` required). Snapshots retain a minimum one-minute interval and one bounded decoder per worker. ShareTV artwork is refreshed after programme changes; unavailable or failing artwork falls back to snapshots and retries metadata in one minute. Verbose worker logs report redacted artwork failure categories and HTTP status codes. Pending schedules can be edited in the admin scheduler, including their sources, start time, destination, and optional nickname. Pending entries can be cancelled; failed, completed, and cancelled entries can be deleted from history. Running entries are protected. Terminal history expires one hour after its recorded finish time; legacy history without a reliable finish/update timestamp receives a persisted one-hour grace period when first observed. Cleanup and history deletion never stop current playback. Existing saved schedules keep their IDs and behavior; no migration is required. A schedule nickname applies to all content from that event, takes precedence over automatic content nicknames, and is truncated safely to Discord’s 32-character limit. Blank leaves nickname behavior unchanged. Nickname permission failures never interrupt scheduled playback. Server and channel names come from cached worker discovery, with IDs shown when names are unavailable. Offline workers have no live discovery results. Discovery is bounded to 5,000 channels per worker, and the API reports an explicit truncation flag if that limit is exceeded.

The dashboard can remove queued videos without interrupting the current stream. For Jellyfin `/Items/<id>/Download` URLs, the worker also tries a short, same-server item metadata lookup for title, runtime, and artwork; video playback still uses yt-dlp and proceeds if metadata is unavailable. Jellyfin artwork URLs may contain the same API key as the supplied media URL so the browser can load them. Public worker pages omit thumbnails whose URLs contain API keys or other credentials.

Click a worker in the dashboard sidebar to open its expanded player. Its URL uses `#/<worker-id>` (for example, `#/one`), so you can bookmark or share a direct link to that worker. Existing `#/worker/<worker-id>` bookmarks still open the same page.

Set `STREAM_DASHBOARD_BASE_URL=https://stream.example.com/` to show a QR code on filler screens. By default, each worker's QR code opens `https://stream.example.com/<worker-id>` (for example, `/one`). Set `STREAM_DASHBOARD_RANDOM_CODES=true` to opt into a random six-letter path that rotates when the worker process restarts; set it on both the CS app bot and workers if they run separately. The public page and its API return 404 unless that worker is connected to the broker, alive, and in a server voice channel. It shows only that worker and permits adding, removing, or reordering queued media plus pause, resume, seek, scrub, and skip. It cannot list other workers or servers, join, switch, or leave channels, change names, or change Music Mode. A worker-ID link is predictable, so anyone who knows another active worker's ID can open that worker's public page; use random codes if that matters. The full control room at the base URL still requires the dashboard password. The idle filler shows a large QR code and the link; the between-video countdown shows the next title and thumbnail when available, a smaller QR code, and seconds remaining. Use the externally reachable HTTPS URL (including any reverse-proxy path), not the container's `localhost` address. With this setting unset, the original test-pattern filler remains.

Each worker also has a **Music Mode** toggle in its authenticated dashboard card. It is off by default and requires `STREAM_DASHBOARD_BASE_URL` so the on-stream QR code can link to that worker's public player. While enabled, queued media keeps its normal progressive source resolution, but its audio is sent as the account's voice audio (the mic track), not the Go Live audio track. Go Live stays open at up to 1080p, 24 fps and 4 Mbps. Lower worker settings are respected. Changing the saved video preset during music leaves the song playing and applies on the next producer. Switching back to video restores the saved preset. Music Mode shows a cover-colored audio spectrum, current artwork and title, a QR code with the worker avatar, the worker link, and a column of upcoming songs with thumbnails and durations when available. The bottom edge of the cover tracks playback, with a moving light for live or unknown durations. One FFT drives the spectrum, reflection, bass waves, rim light, midrange aurora and star brightness. A bass return after a buildup triggers a larger wave. Ambient fireworks bloom for two seconds about every five seconds, independently of the beat. These are frequency-based estimates. Consecutive tracks dissolve into the next cover.

Set `STREAMBOT_VISUALIZER_QUALITY` to `balanced` (default), `performance` (smaller light map, no bursts or cover dissolve) or `ultra` (higher-resolution lights and stars). Set `STREAMBOT_MUSIC_VISUALIZER=false` to disable the spectrum and background animation. The page shows the first 10 songs plus a remaining count; the dashboard holds the full queue. Adding, removing, or reordering songs updates the list without restarting the playing song. Switching modes during playback restarts the current source near its position on the existing Go Live connection; leave the mode off for ordinary video streaming.

Dashboard search offers **All**, **Videos**, and **Playlists** filters. Each page shows up to ten playable results. Select **Queue playlist** to add the collection in order. Jellyfin library search also includes playlists. For playlists containing audio tracks, enable Music Mode first.

Paste a YouTube playlist URL into the dashboard, `/stream play`, `$stream`, or the stream webhook to queue its videos in order with one request. Playlist entries retain their titles, durations, and thumbnails; yt-dlp resolves each video's progressive stream when its turn starts so signed URLs do not expire in the queue. The full playlist must fit `STREAM_QUEUE_LIMIT` (default 100 waiting media items; internal filler and the current or paused item do not count); an oversized playlist is rejected without adding a partial queue. The admin gear menu can change each worker’s queue limit from 1–1000 at runtime. Lowering it keeps existing items and blocks additions until there is room. Changes reset to `STREAM_QUEUE_LIMIT` when that worker restarts. The same menu sets the between-video interval (0–300 seconds; 0 disables it), initially `SBOT_STREAM_BUFFER_SEC` (default 15). It updates pending and future countdowns without interrupting the active video or countdown; Music Mode stays gapless. This interval also resets on worker restart.

The admin gear also sets each worker’s resolution (720p, 1080p, 1440p, or 4K) and target video bitrate (2, 4, 6, 8, 12, 16, 20, or 30 Mbps). Defaults are 1080p and 4 Mbps unless `STREAM_WIDTH`, `STREAM_HEIGHT`, or `STREAM_BITRATE` is configured. Changes apply immediately by reopening the encoder on the existing Go Live connection, with a brief buffering interruption; VOD resumes near its position, live sources reopen at the live edge, paused playback stays paused, and queued items remain in order. Music Mode uses the selected output size too. These settings are private to the admin page and reset to the environment defaults on worker restart. Higher bitrate choices provide headroom for 1440p and 4K. YouTube selects the best available source at or below the worker’s chosen resolution when each item starts, including queued videos and playlists. A resolution change refreshes the active YouTube source before resuming. Set `SBOT_SOURCE_MAX_HEIGHT` only to impose an additional source ceiling; when unset, YouTube follows the selected output resolution. If no rendition fits the ceiling, the available larger rendition remains a playback fallback.

The Docker build bundles the React app automatically. For a local non-Docker run, build it once with `npm ci --prefix web && npm run build --prefix web` before starting the CS bot.

For multiple workers in one container, set:

```dotenv
STREAMBOT_IDS=primary,youtube
SELF_BOT_TOKEN_PRIMARY=...
SELF_BOT_TOKEN_YOUTUBE=...
SBOT_CHAT_COMMANDS_PRIMARY=true
SBOT_CHAT_COMMANDS_YOUTUBE=false
```

An omitted `bot` option targets `STREAMBOT_DEFAULT_ID` (`primary` by default). Every `/stream` subcommand exposes an autocompleted optional `bot` option. `/player [bot]` opens pause, resume, and ±5s/±30s/±1m controls. `/set-stream-name name:<name> [bot]` asks the CS app bot to change the selected worker's nickname in the server where the command is used. The CS bot needs **Manage Nicknames**, and its highest role must be above the streambot's highest role. `STREAM_ALLOWED_USER_IDS` restricts these app-bot controls; when unset, all server members may use them. It is independent from the `$`-only `SBOT_ALLOWED_USER_IDS`. See `streambot.env.example` for the full worker configuration.

The selfbot streams H.264 by default into a Discord voice channel via the selfbot user-token path. Arc VAAPI H.265 and AV1 are opt-in with `VIDEO_CODEC=h265` or `VIDEO_CODEC=av1` plus `STREAMBOT_VIDEO_ENCODER=vaapi`; test client compatibility before using either for a group. This is ToS-adjacent; use a dedicated/throwaway Discord account, never a token used elsewhere, and do not run both apps on the same Discord account.

### Selfbot commands (in-channel, prefix `$` by default)
The primary worker keeps these legacy cross-server commands enabled by default. Secondary workers default to broker-only. Override either worker with `SBOT_CHAT_COMMANDS_<WORKER_ID>=true|false`; hyphens in IDs become underscores in the env suffix. When multiple workers listen for chat commands, an unqualified command such as `$join` executes only on `STREAMBOT_DEFAULT_ID` (`primary` by default). Add a colon suffix to target another worker: `$join:youtube`, `$stream:youtube <url>`, `$scrub:youtube +30s`, and so on. Each listener ignores commands addressed to another worker, preventing duplicate execution.

- `$stream <url>` — start streaming a URL. The URL can be:
  - a **ShareTV slug** or `/s/<slug>` link (resolved via `SHARETV_BASE/api/public/share/:slug`, prefers `hls_url`)
  - a **direct** media URL (`.m3u8` / `.ts` / `.mp4` / `.mkv`)
  - any **yt-dlp**-support URL (YouTube, Twitch, Vimeo, Facebook, news sites, …). `yt-dlp` must be on the container `PATH` (or set `YTDLP_PATH`).
  - a **Twitch live channel** through native yt-dlp only, using the selected combined HLS rendition. Twitch failures do not fall back to Chromium. Presence shows the broadcast title and streamer/category. Offline channels and protected playback requiring a content decryption module are reported directly; DRM, subscription and region restrictions are not bypassed.
  - an **HTML5 player page** when yt-dlp cannot resolve it. The worker checks that headless Chromium can play and capture its video, queues it as **Live Stream**, then reopens the page when playback begins. Docker installs one browser for `playwright-core`. The default is `chromium-headless-shell`. Build with `docker build --build-arg BROWSER_PACKAGE=chromium -t streambot:chromium .` for full Debian Chromium in its place. Stream probes still run headless with isolated profiles. The full binary alone does not provide a remote desktop or Dot sign-in UI. It records the player's audio and video as a local WebM feed for FFmpeg; it does not expose a reusable HLS URL. Playback depends on the site's player remaining usable in headless Chromium. Set `STREAMBOT_BROWSER_FALLBACK=false` to disable it or `STREAMBOT_BROWSER_PATH` to use another Chromium executable.
    If a page works in normal Chrome but rejects its headless browser identifier, `STREAMBOT_BROWSER_USER_AGENT` optionally sets the browser context User-Agent while retaining headless capture. Leave it unset by default. Use a current identifier compatible with the installed browser and revisit it after browser updates; this is a diagnostic compatibility override, not a guarantee that a site permits playback. No cookies or persistent profile are added.

To preview a URL locally with the production resolver and browser capture path, install `ffplay` and run `npm run preview-stream -- '<url>'`. The script does not connect to Discord. Close the ffplay window or press Ctrl+C to stop it.

The pinned video library receives a targeted native transport backport during `npm ci`: adaptive video pacing and RTX SSRC association. The encoder and demuxer versions stay pinned. Run `npm test` for pacing and installation checks, and `node scripts/validate-native-rtx.cjs` for a bounded localhost WebRTC/NACK retransmission check. The latter needs permission to open local UDP sockets and does not connect to Discord. These checks establish local transport behavior, not a production freeze fix.

Per-second stream health is available as optional OpenTelemetry metrics instead of `tel:` log lines. Set `STREAMBOT_OTEL_METRICS=true`, `OTEL_EXPORTER_OTLP_ENDPOINT=https://your-openobserve-host/api/default`, and `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20<base64(email:password)>` in the workers' environment. Each worker exports bounded 10-second batches to `/v1/metrics` with its `streambot.worker.id` attribute. `VERBOSE=true` still enables other debugging, but does not turn the per-second health logs back on.

For a temporary stutter investigation, set `STREAMBOT_OTEL_SAMPLE_MS_ONE=250` to sample worker `one` four times per second. Replace `ONE` with the worker ID in uppercase, with hyphens changed to underscores. The global `STREAMBOT_OTEL_SAMPLE_MS` applies to all workers; allowed values are `250`, `500`, and `1000` (default). Fast sampling adds per-track native-send duration, pacing lateness, timestamp-step error, sync wait, rejected-frame and reset rates, plus process RSS. Frame and byte rates remain per-second values. Sampling does not alter media pacing or encoding. Remove the override after diagnosis to return to 1 Hz and reduce metric volume.
- `$stream stop` / `$stop` — stop and leave voice.
- `$stream status` / `$status` — current stream summary.
- `$ping` — liveness echo.

### Age-restricted YouTube videos

yt-dlp needs an authenticated YouTube cookie file to resolve videos that require sign-in. The bot first tries URLs without cookies and retries with this file only if that lookup fails, so public videos keep their public format selection. The authenticated retry uses yt-dlp's default clients first; Safari is a fallback only if that retry fails with unavailable formats or age restrictions. Export **YouTube-only cookies** in Netscape format from an age-verified account. Follow [yt-dlp's YouTube cookie instructions](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies): sign in using a fresh private browser window, visit `https://www.youtube.com/robots.txt` in that same tab, export the `youtube.com` cookies, and close the private window. The file's first line should be `# Netscape HTTP Cookie File` or `# HTTP Cookie File`. Treat it like a password.

Place the file in the existing persistent data directory on the Docker host, for example `/path/on/host/10man-bot-data/youtube-cookies.txt`, and restrict it with `chmod 600`. Add this to the container's env file, then restart the container:

```dotenv
YTDLP_COOKIES_FILE=/app/data/youtube-cookies.txt
```

The existing `/path/on/host/10man-bot-data:/app/data` mount makes the file available to the bot; no image rebuild is needed when you refresh the cookies. The entrypoint sets ownership of `/app/data` for the `node` user. Check that the mounted file works without downloading a video:

```bash
docker exec --user node cs2-team-draft-bot yt-dlp --js-runtimes node \
  --cookies /app/data/youtube-cookies.txt --dump-json --no-playlist \
  'https://www.youtube.com/watch?v=qOqYIVKfV-U' >/dev/null
```

If yt-dlp still asks you to sign in, re-export the cookies from an account that can play the video in a browser. YouTube may rotate active-session cookies, so close the private window after exporting. Keep the cookie file out of Git and out of the Docker build context.

### Inbound webhook (for IPTV-Share / ShareTV to POST a trigger)
- `POST /webhook/stream` on `:8081` (per `STREAMBOT_WEBHOOK_PORT`), with body (structured or legacy Discord-webhook shape — both accepted) and HMAC header:
  ```
  x-webhook-secret: $(printf '%s' '<raw body>' | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
  ```
- `GET /health` → `{"ok":true,"service":"streambot","streaming":<bool>}`
- `GET /webhook/help` → schema doc.

**The outbound side of the webhook is implemented in the `iptv-share` repo.** A prompt describing that change is in `docs/iptv-share-prompt-for-outbound-webhook.md` in this repo.

### GPU decode (optional)
Set `HARDWARE_ACCEL=true` and bind a GPU render node at deploy time. The video lib defaults to `/dev/dri/renderD128`; override with your render node if different:
```
docker run ... --device /dev/dri/renderD128 ...
```
`FFMPEG_PATH` must point to an ffmpeg that has `vaapi` support (`ffmpeg -hwaccels` should list `vaapi`).

## Troubleshooting

- **Bot says `yt-dlp could not resolve that URL` on an iptv-share link** — set `SHARETV_BASE` to a base URL that is *reachable from the bot* (not your browser/host). Inside Docker use `http://host.docker.internal:8080` (Mac/Win) or the compose service name / host LAN IP (Linux). A bare slug (`$stream dlp-test`) works the same way once `SHARETV_BASE` is set.
- If you see `Error: Used disallowed intents`, enable **Server Members Intent** in your bot settings in the Discord Developer Portal.
- If `/team-draft` says it must be used in a server, re-invite/update the bot commands and run it in a guild text channel (not a DM/app home).
- If mock voice says it is not in server context, the command is being executed outside a guild context (or stale command registration). Re-register commands and run from a server text channel.
- If new/updated commands do not appear, set `DISCORD_GUILD_ID` and restart bot; global command updates can take up to ~1 hour to propagate.
- If commands appear twice, you likely have both global and guild registrations. Keep `DISCORD_GUILD_ID` set and leave `KEEP_GLOBAL_COMMANDS` unset/`false` so startup clears globals.
- If logs show the voice WebSocket receives Opcode 8 Hello and then falls back to `signalling`, make sure you rebuilt with `@discordjs/voice` 0.19+ and `@noble/ciphers`; Discord's modern voice gateway/DAVE flow can reject older voice clients before audio reaches `Ready`. If voice tests join the channel but logs say the connection did not report `Ready`, the bot now keeps the voice session alive and queues audio instead of disconnecting. If audio still never plays, run `/audio-status`; if the connection is not `ready`, verify the bot has the **GuildVoiceStates** gateway intent in code, **Speak** permission in the channel, and that the host/container can make outbound UDP connections to Discord voice servers. Admin permissions do not replace required gateway events or network connectivity. The bot no longer joins self-deafened by default; set `VOICE_SELF_DEAF=true` only if you want that music-bot behavior. With `AUDIO_DEBUG=true`, the bot also logs raw `VOICE_STATE_UPDATE` for itself and `VOICE_SERVER_UPDATE`; both are required before `@discordjs/voice` can leave `signalling`. Set `AUDIO_DEBUG=true` to log each TTS step (request received, Google TTS HTTP response, MP3 byte count, ffmpeg decode byte count, PCM queue length, voice connection status, and audio player status). TTS speech is now held in the queue until Discord voice reaches `Ready`; if it stays `signalling`/`connecting`, the queue will remain non-zero and the issue is the voice transport rather than Google TTS or ffmpeg.

### Optional Discord player presence

Set `STREAMBOT_PRESENCE_APPLICATION_ID` to the Application ID of your registered
Discord application (or supply the existing `DISCORD_CLIENT_ID`) and set
`STREAM_DASHBOARD_BASE_URL` to the public dashboard URL. Missing or malformed
application IDs disable this feature; a syntactically valid ID must still belong
to a real application. Workers publish an **Open Player** Rich Presence button
while joined to voice, using the same worker URL or random access code as their
QR artwork. Other activities and custom status are preserved. Leaving voice
removes this activity. Rapid updates are coalesced to five seconds; public URL or
code changes are detected within fifteen seconds. Gateway ready/resume refreshes
the activity. Failed updates are best effort and do not interrupt playback.

Discord controls where Rich Presence appears, usually on the activity/profile;
placement on a Go Live card is not guaranteed. This trial has local payload and
lifecycle coverage and still requires testing from another Discord account with
a real application ID to confirm button visibility and behavior.

The activity name uses the current content/chapter title, with playback status
as its details and the source (Jellyfin, YouTube, ShareTV, or Other) as its state.
Discord controls the final layout and font styling. The activity also shows
native VOD timing
(or live elapsed time), available thumbnail artwork, and a worker-avatar badge
with a static title tooltip on the large image. The badge has no hover text.
Paused activities omit advancing timestamps. Titles are capped at 90 characters.
A fifteen-second observer checks configuration and content changes, but steady
playback does not send periodic presence updates. Native Discord timestamps
advance between track, chapter, pause, resume, and seek updates. Discord controls
progress-bar rendering.
ShareTV programme titles and artwork metadata continue refreshing for enabled
Rich Presence even when nickname and content-aware preview switches are off.

Safe thumbnails and the account avatar use the installed library's Discord
external-assets endpoint; the presence serializer sends only public image URLs. The
avatar resolves first, followed by artwork in separate requests so a failed
thumbnail cannot prevent the avatar badge. There is at most one request in
flight and up to two requests per lookup cycle, with at least one second between
cycles. Newly available artwork schedules a dedicated wake after that short
interval instead of waiting for the fifteen-second observer. A 32-entry cache
includes failures. Stale results are ignored on worker URL,
channel, artwork, or lifecycle changes. The library exposes no request cancellation
for this helper: a stalled request blocks further optional artwork lookups until
it settles, without blocking playback or text/button updates.

Credential-bearing image URLs (including Jellyfin API-key images) are excluded
from Discord requests; those sources use the safe worker avatar when available.
Unavailable external artwork also uses that avatar as its large-image fallback.

Set `STREAM_BRAND_TITLE=Chomirack` in the container environment to customize the dashboard, browser title, and stream artwork. It defaults to `Chomirack`; blank values use that default. Restart the container after changes; no web rebuild is required. Set the same value on separately hosted workers. Display names are trimmed to 100 characters and control characters are removed.

### Voice parties

Create a voice channel such as “Start a Party” and set `PARTY_LOBBY_CHANNEL_ID` to its ID. Joining it creates a public voice party and moves you into it. Set `PARTY_CATEGORY_ID` to a category you create, or leave it empty to use the lobby’s category. Put “Start a Party” in that category to place generated parties immediately below it, ahead of the other voice channels. If the configured category is separate from the lobby, generated parties appear at the top of that category. The feature operates in the configured lobby’s server. Set `PARTY_NAMES` to comma-separated default names, such as `Alpha,Bravo,Charlie,Delta`. New parties cycle through those names in order, continuing across bot restarts. When empty, the defaults are Alpha, Bravo, Charlie and Delta. Set optional `PARTY_NAME_PREFIX="Party - "` to prefix every newly created or renamed party, including custom names. The default prefix is empty. Trailing spaces are preserved and the final name is limited to 100 characters. Existing channels retain their names until renamed.

Use `/party create name [private]` to create a named party. The optional private field suggests true/false and defaults to false. Custom names do not advance the default name rotation. Use `/party set-name name` to rename the party you own in your current channel. Use `/party invite user` to start a private party from outside a party or invite someone to your current private party. You can create multiple parties. Joining the lobby or creating a party from Discord while connected moves you to the new channel. MCP `party-create` keeps you in your current channel by default. Pass `moveCreator: true` to move into the new party. Invited members receive the party’s role, granting visibility and voice access. Discord administrators can still see private channels.

The bot needs View Channels, Connect, Move Members, Manage Channels and Manage Roles. Its role must be above the party roles it manages. Party records persist in the configured SQLite data file. Empty parties enter cleanup and are checked every `PARTY_CLEANUP_INTERVAL_MINUTES` (default 15). Cleanup removes the voice channel, associated role and stored record, with restart reconciliation and retries for failed deletions.

### Jellyfin browsing

Set `JELLYFIN_BASE_URL` and `JELLYFIN_API_KEY` on the main bot and streaming workers. Use the Jellyfin server URL, including any base path. Set optional `JELLYFIN_USER_ID` to scope library browsing to a Jellyfin user. In the expanded admin player, open **Browse Jellyfin** to find a movie or episode, or open a series and queue a whole season. The entire season must fit the worker’s available queue capacity. Public player links can browse and queue from the library when `JELLYFIN_PUBLIC_BROWSE=true` is set on the main bot.

For combined MCP search, call the top-level `search-content` tool with `{"query":"nature documentary"}`. The query goes to YouTube and, when configured, Jellyfin. Every result has a `type` of `static-content` or `playlist`. Pass either as an optional `type` filter, or omit it for mixed results. Search descriptions omit links and the word YouTube. The `query_results` array includes up to ten playable entries per service with title, description, duration in seconds, and available year and episode details. Results omit provider fields, artwork, original links and catalog IDs. One service can still return matches if the other fails.

Pass the returned `url` unchanged to `play` or `queue` as `source`, or mix links in `sources` (up to ten). These opaque links use the origin of `MCP_RESOURCE_URL` and work only inside the authenticated MCP process for the same subject. They expire after 30 minutes or on restart. There is no public redirect. Already queued items continue to work after expiry. Metadata can still identify the content. Use the dedicated library commands for browsing seasons.

Use `discord-control` with `jellyfin-search` to find an item or browse a series or season. Use `queue-jellyfin` with the worker ID and an item ID, or pass an exact movie title or a series title and season number. For example, use `{"command":"queue-jellyfin","arguments":{"workerId":"one","title":"The Sopranos","seasonNumber":"1"}}` to queue Season 1 on a worker already in voice.

### ChatGPT bot controls

Enable `MCP_ENABLED=true` on the instance running the main bot, broker and dashboard. Set `MCP_RESOURCE_URL` to the dashboard's externally reachable HTTPS URL with the `/mcp` path. Route both `/mcp` and `/.well-known/oauth-protected-resource/mcp` to the dashboard and forward the Authorization header. The normal dashboard password is separate.

Set `MCP_DISCORD_GUILD_ID` to the home server and `MCP_DISCORD_USER_ID` to the operator's Discord user ID. Set `MCP_OAUTH_SUBJECT` to that operator's exact subject at your OAuth provider. Configure `MCP_OAUTH_ISSUER`, `MCP_OAUTH_INTROSPECTION_URL`, and the introspection service's `MCP_OAUTH_CLIENT_ID` and `MCP_OAUTH_CLIENT_SECRET`. The introspection service must support HTTP Basic client authentication and report `active`, `exp` (Unix seconds), `aud` (including the exact MCP resource URL), `sub`, and `scope` (including `MCP_OAUTH_SCOPE`, default `bot:control`). Only HTTPS OAuth endpoints are accepted.

Add the custom MCP server in ChatGPT with the resource URL and **OAuth**. Use an OAuth provider with discovery and Authorization Code + PKCE S256. If registering a static ChatGPT client, register the exact redirect URI shown by ChatGPT and enter that client's credentials in ChatGPT. Those credentials can differ from the bot's introspection credentials. Configure the provider to issue access tokens for this resource and scope. See [ChatGPT plugin authentication](https://developers.openai.com/plugins/build/auth).

The server exposes two tools. `search-content` takes a search query. `discord-control` takes `command` and an optional `arguments` object. Its subcommands are `join`, `play`, `pause`, `resume`, `skip`, `stop`, `queue`, `queue-list`, `queue-reorder`, `queue-remove`, `set-music-mode`, `jellyfin-search`, `queue-jellyfin`, `list`, `move`, `party-create`, `party-split`, `list-stream-workers`, `list-stream-schedules`, `schedule-stream`, `cancel-stream-schedule`, `sharetv-create-link`, `sharetv-schedule-hint`, and `sharetv-catalog`. Existing Discord permissions and server/operator restrictions apply to each subcommand. Party commands require the party lobby configuration. The combined tool includes writes, so its metadata marks it as potentially destructive.

Server administration uses the same `discord-control` tool. Use `list-roles`, `create-role`, `edit-role`, `move-role`, `delete-role`, `assign-role`, and `remove-role` to manage roles. Use `list-channels`, `create-channel`, `edit-channel`, and `delete-channel` to manage text channels, voice channels, and categories. `create-channel` accepts `type` of `text`, `voice`, or `category`. Pass a category’s `parentId` to place a channel inside it. When Dot is enabled, MCP `send-message` posts through Bubbles. Delivery failures do not switch identities. With Dot disabled the primary bot handles messages. Mention notifications stay disabled.

Supply `channelId` and `content`, `embeds`, or both. Embeds accept Discord JSON with title, description, URL, integer color, ISO timestamp, author, footer, image, thumbnail and fields. Use `icon_url` for icons. Both sender and operator need Embed Links for rich messages. A message allows 10 embeds and 6,000 combined characters across their text fields.

- `set-member-nickname` takes `userId` and `nickname` (up to 32 characters, empty string resets). Both the operator and primary bot need Manage Nicknames and sufficient role rank.
- `disconnect-member` takes `userId` and optional `sourceChannelId` to prevent disconnecting someone who already switched channels. Both principals need View Channel and Move Members in the source. This leaves server membership unchanged.
- `search-members` accepts `guildId`, `query`, and optional integer `limit` (1–100, default 20). It searches username and server nickname prefixes across the whole server, including offline members and members outside voice. Results contain `userId`, `username`, `displayName`, `nickname`, and `bot`. Select the intended member ID explicitly when multiple members match.
- `move-role` accepts `guildId`, `roleId`, and exactly one of `aboveRoleId` or `belowRoleId`. It places the role immediately next to the anchor, preserves the relative order of all other roles, and verifies the order against a new Discord role read. The target must be unmanaged and the destination must remain below the primary bot’s highest role and the operator’s highest role (unless the operator owns the server). Both must have Manage Roles. It returns `roleId`, `position`, `anchorRoleId`, and `verified`. For example, to put a role below the admins, call `{"command":"move-role","arguments":{"guildId":"123456789012345678","roleId":"234567890123456789","belowRoleId":"345678901234567890"}}`.

`set-bot-nickname` changes the server nickname of a streaming worker by `workerId`. Omit `workerId` to change the primary bot’s nickname. Pass an empty `nickname` to reset it. A worker using content-derived nicknames may replace a manual nickname when the content changes.

Existing admin commands default to `MCP_DISCORD_GUILD_ID`. `search-members` and `move-role` require an explicit `guildId`. Add a comma-separated `MCP_DISCORD_ADMIN_GUILD_IDS` on the main bot to authorize other servers that the primary bot belongs to. Commands check the configured operator’s and bot’s Discord permissions and role hierarchy.

For example, call `discord-control` with `{"command":"party-create","arguments":{"name":"Movie Night","private":true}}` or `{"command":"list-stream-workers"}`. `schedule-stream` takes `workerId`, `guildId`, `channelId`, `startAt`, `sources`, and optional `nickname`. `move` takes `sourceChannelId`, `channelId`, and `userIds`. `party-split` takes two `names`. `list-stream-schedules` takes `workerId`, and `cancel-stream-schedule` additionally takes `scheduleId`. ShareTV hint takes `source`, and catalog search takes `query`. Existing ShareTV links can be scheduled directly. Catalog search requires the ShareTV API extension below.

ShareTV commit `9a6bca5` adds the read-only `GET /api/integrations/discord/catalog?q=<query>` endpoint. Configure `SHARETV_BASE`, `SHARETV_API_KEY`, and `SHARETV_MCP_CATALOG_PATH=/api/integrations/discord/catalog`. Existing preview-read keys can search. Results provide `title`, `programmeId`, `channelId`, `startAt`, and `endAt`, and the bot derives `startsAt`/`endsAt` Unix-second strings for range creation. Existing catalog results containing a same-origin playable `source` are also accepted. Search does not create links. Pass the chosen `programmeId` to `sharetv-create-link`, then use the returned `source` to play, queue, or schedule the event. Link creation requires the key's separate creation permission.

For MCP troubleshooting, request the canonical metadata route. A JSON 404 means MCP is disabled, while JSON 503 means configuration is invalid. Startup logs list missing or invalid setting names without their values. An enabled instance logs `[bot-mcp] OAuth routes enabled`. A 401 challenge on unauthenticated `/mcp` is expected. HTML or a missing-assets error suggests an older image or proxy route reaching a different service.

The image workflow publishes `latest` from `main`. Changes on this branch use `branch-feature-iptv-share-streaming`. Pull the intended image and recreate the container after changing its runtime environment. Restarting an existing container retains its original Docker environment.

For Keycloak, use the realm issuer URL whose discovery document advertises authorization, token and introspection endpoints, such as `https://auth.example/realms/chomirack`. Use that realm's HTTPS introspection endpoint. Enable client authentication on the introspection client and configure its client ID and secret on the bot. Configure an audience mapper so the access token and introspection response include the exact `MCP_RESOURCE_URL` as an audience, and grant the configured scope to the ChatGPT OAuth client.

MCP playback commands require both the main bot and streaming workers to run the updated image. Workers advertise `scoped-playback` support. `queue` takes `workerId`, `guildId`, `channelId`, and a single `source` with the same supported URLs and playlist handling as the web app, including YouTube, Twitch, ShareTV and Jellyfin. It requires the worker to already be active in that permitted voice channel. `set-music-mode` takes the same destination fields and an explicit boolean `enabled`. The worker rechecks the destination inside its serialized playback operation, including after source resolution, so these calls cannot join or switch a worker to a different channel. Turning music mode on or off can briefly buffer current playback.

`play` takes `workerId`, `guildId`, and `channelId` plus the media source and can join an idle worker and start playback in one call. When content is already playing in the selected destination, the source goes to the waiting queue. `pause`, `resume`, `skip`, and `stop` take the same worker and destination fields. `stop` stops playback and leaves voice. These operations require workers advertising `scoped-stream-control`.

### Dot voice bridge

Run the [browser sidecar](tools/dot-sidecar/README.md) on the same private Docker network.
In the main container set `DOT_ENABLED=true`, `DOT_URL=http://drafty-sidecar:8787` (use your
sidecar container name), matching `DOT_API_KEY`, `DOT_OWNER_ID` (your Discord ID),
`DOT_GUILD_ID` (the server ID) and `DOT_BOT_TOKEN` (a dedicated Discord application bot).
Give it View Channel, Connect, Speak and application commands. Restart the main
container in `MODE=bot` or `MODE=all`. Its supervisor starts the adapter independently
of the stream workers. Never put the sidecar admin password in the main app.

Mention Bubbles explicitly in a server text channel to submit a question. Set `MCP_DISCORD_USER_ID` to the same account as `DOT_OWNER_ID` and use the same home guild. Give Bubbles View Channel, Send Messages, Read Message History and Embed Links, plus Send Messages in Threads where needed. Only the owner can trigger this. Close the sidecar desktop and leave the Dot editor empty. The reply is public and may draw on private context in the signed-in conversation. Refresh the Discord MCP tool in ChatGPT after upgrading both containers. Dot must be able to call the tool and may need approval.

Join voice and use `/bubbles-join`. Only your Discord audio goes to Dot, and everyone
in the channel hears replies. Use `/bubbles-leave` to hang up. Either party hanging
up, your moving channels, or a dropped relay ends the session.

Set `DOT_DISCORD_USER_ID` to the dedicated Dot account’s Discord ID outside the worker pool to enable `{"command":"leave"}` on OAuth MCP only. It accepts no arguments and disconnects only that account in `MCP_DISCORD_GUILD_ID`. The operator and primary bot need Move Members in Dot’s channel. The adapter detects the disconnect and ends its call while keeping the browser signed in.

ShareTV link creation is available through `discord-control` command `sharetv-create-link`. Pass `programmeId` as a positive integer string, or pass `channelId`, `startsAt`, and `endsAt` as positive integer strings with times in Unix seconds. An optional `title` labels the share. Example arguments are `{"programmeId":"42","title":"MNF"}`. The response includes `slug` and the playable `source` URL for use with `play`, `queue`, or `schedule-stream`. The call creates a link immediately and does not schedule playback. ShareTV must include commit `2efcd3c` or later, with **Allow link creation** enabled for the configured `SHARETV_API_KEY`. Existing preview-only keys require that permission upgrade. Programme search uses the read-only catalog endpoint described above.

`play` and `queue` accept either `source` or an ordered `sources` array (1–10 links), using the same URL and playlist resolution as the web app. A batch returns per-index acceptance results; failures do not undo earlier accepted items, and a deadline can leave later items unprocessed. `queue-list` returns waiting item IDs/titles with `total`, `offset`, and up to 100 items (`offset`/`limit` are decimal strings). `queue-reorder` takes the complete ordered `ids` list; `queue-remove` removes up to 100 selected `ids`. All queue commands require the exact active worker/server/channel, and require rebuilt workers.

MCP streaming control uses each worker’s dashboard channel discovery and lists channels where the configured operator also has View Channel and Connect permissions. With no server lists configured, each worker discovers the servers it has joined. If `STREAM_DASHBOARD_SERVER_IDS` or `MCP_DISCORD_GUILD_IDS` is configured on the main bot, MCP limits streaming to the home server and the IDs in those lists, subject to the selected worker’s own dashboard server list. The main bot can discover and use external destinations through the selected worker even if the primary Discord bot is absent from that server. Party commands, member moves, and scheduled streams use the home server.

`join` with only `workerId` joins the configured operator’s current accessible voice channel. To join someone else, supply their Discord user ID as `targetUserId`. To choose a channel by name, call `list-stream-workers` for the selected worker and pass the destination’s `guildId` and `channelId` to `join`. Use `refresh: true` on the list call to refresh the worker’s discovery. A connected worker switches using the dashboard’s move path, which opens a new Go Live session in the destination and carries forward playback and the queue. Successful joins return the destination IDs for subsequent playback calls. Rebuild both the main bot and workers to enable worker-side discovery for MCP.

### App Control API

Sign in to the admin dashboard and open **API keys** in the top bar. Generate a named key, choose its permissions and expiry (1–365 days), and copy it once. Keys are hashed in `app-api-keys.json` alongside the schedule store in the persistent data directory. Revoke a key from the same dialog. Keys work with the versioned API using `Authorization: Bearer <key>` over HTTPS. Dashboard passwords and MCP OAuth continue to use their respective endpoints.

- Monitoring: read and manage diagnostic captures and run bounded Jellyfin benchmarks.
- Playback: queue, pause, resume, seek, skip, clear/reorder queues, and switch music mode.
- Worker management: join, move, stop, rename, change previews, queue preferences and video quality. Also required when playback joins or switches a channel.
- Scheduling: manage scheduled streams and ShareTV share creation.
- Discord administration: use the existing Discord administration and party commands with the configured operator's permissions.

All keys may read worker state and discover media/channels. Only the dashboard password can create or revoke API keys. The Discord control registry uses `MCP_DISCORD_GUILD_ID`, `MCP_DISCORD_USER_ID` and the existing allowed server settings, independently of whether MCP OAuth is enabled. Worker actions, monitoring and scheduling work without those Discord operator settings.

| Method and path | Purpose |
| --- | --- |
| GET /api/v1/workers | Worker status, queues, configured quality, accessible channels |
| GET /api/v1/commands | Permitted Discord command schemas |
| POST /api/v1/control | Same command and arguments object as discord-control |
| POST /api/v1/workers/:id/actions | Dashboard action object (operation, plus action fields) |
| GET /api/v1/workers/:id/channels?refresh=true | Channel discovery |
| GET /api/v1/workers/:id/search?q=term | YouTube search |
| GET /api/v1/workers/:id/jellyfin?q=term | Jellyfin search; use seriesId or seasonId to browse |
| GET/POST /api/v1/workers/:id/schedules | List or create scheduled playback |
| PUT/DELETE /api/v1/workers/:id/schedules/:scheduleId | Edit or delete a schedule |
| POST /api/v1/workers/:id/diagnostics | Start capture: durationSec (5–300), sampleMs (250/500/1000) |
| DELETE /api/v1/workers/:id/diagnostics | Stop capture early |
| GET /api/v1/workers/:id/metrics | Recent capture samples and status |
| GET /api/v1/workers/:id/events | Recent capture transport and interruption events |
| POST /api/v1/workers/:id/benchmark | Idle worker Jellyfin benchmark: itemId or source, durationSec (3–15), offsetSec, stage, audioIndex |

Both main app and stream workers must be rebuilt. No OpenTelemetry collector or verbose logging is required for diagnostic captures. One capture per worker is retained in memory (up to 1200 samples and 200 events), automatically stops after its duration, and is replaced by the next capture. It follows successive media while the capture is active. Metrics describe worker-side FFmpeg progress, buffer use, audio/video handoff, RTCP feedback, worker CPU/RSS and host memory/load; they do not measure a spectator's decoder. The benchmark uses the original Jellyfin file and the worker's configured encode graph, drains output locally, and disables input read-rate throttling for the benchmark only. It requires the selected worker to be disconnected from voice, and has a 40-second timeout. GPU decode utilization requires host/driver instrumentation. Benchmark stages are `read` (compressed video/audio remux and input Mbps), `decode` (video decode to discarded frames), `scale` (decode and the production scaling/padding filter), `video-encode` (production video encode without audio), `audio` (selected track converted to stereo Opus), and `full` (default). Use `audioIndex` (zero-based) to compare audio tracks in the audio or full stage. With playback and worker-management permissions, a monitoring key can also supply an explicit Jellyfin HTTP(S) Download URL in `source` to compare LAN and configured server paths. Each stage is a separate bounded request. Compare `realtimeFactor` between stages rather than raw FPS when source and output frame rates differ.

The CLI harness reads credentials from `CHOMIRACK_API_URL` and `CHOMIRACK_API_KEY`:

```bash
node scripts/app-control.cjs workers
node scripts/app-control.cjs commands
node scripts/app-control.cjs capture one '{"durationSec":60,"sampleMs":250}' > capture.json
node scripts/app-control.cjs benchmark one '{"itemId":"JELLYFIN_ITEM_ID","durationSec":10}'
node scripts/app-control.cjs action one '{"operation":"set-video-quality","height":1080,"bitrateKbps":8000}'
```

Run capture while the test content is playing. The capture command waits for completion, prints the recorded metrics and events, and stops the same capture if necessary. Use a dedicated test worker/channel for actions that change playback.
