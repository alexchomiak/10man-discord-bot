FROM node:22-trixie-slim AS deps

WORKDIR /app
ENV NODE_ENV=production
ARG TARGETARCH

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY scripts/patch-node-av.js scripts/patch-discord-transport.js ./scripts/
# Both bundled FFmpeg CLIs duplicate the system binary in the runtime.
RUN SKIP_FFMPEG=true npm ci --omit=dev \
  && rm -rf node_modules/ffmpeg-static node_modules/node-av/binary/ffmpeg \
  && rm -rf node_modules/better-sqlite3/deps node_modules/fluent-ffmpeg/coverage \
  && find node_modules/better-sqlite3/build -type f ! -name better_sqlite3.node -delete \
  && case "$TARGETARCH" in amd64) zmq_arch=x64 ;; arm64) zmq_arch=arm64 ;; *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; esac \
  && zmq_abi="$(node -p 'process.versions.modules')" \
  && zmq_addon="node_modules/zeromq/build/linux/$zmq_arch/node/glibc-$zmq_abi-Release/addon.node" \
  && test -f "$zmq_addon" \
  && find node_modules/zeromq/build -name addon.node ! -path "$zmq_addon" -delete \
  && node -e "require('better-sqlite3'); require('zeromq'); require('@lng2004/node-datachannel'); import('node-av')" \
  && npm cache clean --force

FROM node:22-trixie-slim AS dashboard-build
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM node:22-trixie-slim

WORKDIR /app
ENV NODE_ENV=production

# ca-certificates + gosu are needed by the CS2 bot.
# ffmpeg is required by the Discord video-stream library: it spawns a SYSTEM
# ffmpeg binary (fluent-ffmpeg), which must be built with the libzmq muxer
# (Discord sends stream data over a ZMQ socket). Debian trixie's ffmpeg
# ships with libzmq and pulls in the libva2 runtime for VAAPI.
# The CS2 bot also uses this binary for music and TTS audio decoding.
#
# Optional, for explicitly selected VAAPI encoding inside this image:
#   - Intel GPU : Intel Media Driver (`intel-media-va-driver`)
#   - NVIDIA GPU: keep software encode; hardware paths need the NVIDIA
#                 container toolkit (docker run --gpus all) + matching
#                 driver/runtime libraries, which are deployment-specific.
# Core: everything the bot needs on any arch.
# Intel Media Driver supports modern Intel graphics, including Arc. It is
# x86-only, so installation is best-effort for arm64 development builds.
# Install exactly one browser. The full build can also run headless.
ARG BROWSER_PACKAGE=chromium-headless-shell
RUN case "$BROWSER_PACKAGE" in chromium-headless-shell) other=chromium ;; chromium) other=chromium-headless-shell ;; *) echo "Invalid BROWSER_PACKAGE" >&2; exit 1 ;; esac \
  && printf '%s\n' 'path-exclude=/usr/share/man/*' 'path-exclude=/usr/share/doc/*' 'path-include=/usr/share/doc/*/copyright' > /etc/dpkg/dpkg.cfg.d/01-runtime-docs \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates gosu ffmpeg fonts-dejavu-core libva2 vainfo curl jq openvpn wireguard-tools iproute2 unzip "$BROWSER_PACKAGE" \
  && test -x "/usr/bin/$BROWSER_PACKAGE" \
  && test ! -x "/usr/bin/$other" \
  && { apt-get install -y --no-install-recommends intel-media-va-driver \
       || echo "skip: Intel VAAPI drivers unavailable on this architecture"; } \
  && rm -rf /var/lib/apt/lists/*

# Intel's modern VAAPI backend.
ENV LIBVA_DRIVER_NAME=iHD STREAMBOT_BUNDLED_BROWSER=/usr/bin/${BROWSER_PACKAGE}

# yt-dlp is an EXTERNAL binary (not an npm package) used by the selfbot's
# resolver (src/streambot/sources.js) to turn platform page URLs
# (twitch.tv, youtube.com, vimeo.com, …) into direct media URLs that ffmpeg
# can play. We use the SELF-CONTAINED release assets (yt-dlp_linux /
# yt-dlp_linux_aarch64 / yt-dlp_macos) — the plain `yt-dlp` asset is a Python
# script and would require python3, which this image does not ship.
# TARGETARCH is set by Docker buildx (amd64 | arm64 | arm).
# Override the install with YTDLP_PATH if you prefer your own.
# This nightly fixes YouTube extraction failures in the previous stable pin.
# Stable YTDLP_VERSION overrides still use the main release repository.
ARG YTDLP_VERSION=2026.10.10.233141
ARG TARGETARCH
RUN case "$TARGETARCH" in \
        amd64)  ASSET=yt-dlp_linux ;; \
        arm64)  ASSET=yt-dlp_linux_aarch64 ;; \
        arm*)   ASSET=yt-dlp_linux_armv7l ;; \
        *)      echo "yt-dlp: unsupported TARGETARCH '$TARGETARCH'" >&2; exit 1 ;; \
    esac \
  && case "$YTDLP_VERSION" in \
        *.*.*.*) YTDLP_REPO=yt-dlp/yt-dlp-nightly-builds ;; \
        *)       YTDLP_REPO=yt-dlp/yt-dlp ;; \
    esac \
  && curl -fsSL "https://github.com/${YTDLP_REPO}/releases/download/${YTDLP_VERSION}/${ASSET}" \
      -o /usr/local/bin/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp \
  && yt-dlp --version

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts ./scripts
COPY --from=dashboard-build --chown=node:node /web/dist ./web/dist
COPY pia-ca.rsa.4096.crt /usr/local/share/pia/ca.rsa.4096.crt
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY docker-entrypoint-vpn.sh /usr/local/bin/docker-entrypoint-vpn.sh
COPY --chown=node:node run.sh /app/run.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-entrypoint-vpn.sh /app/run.sh \
  && mkdir -p /app/data \
  && chown node:node /app /app/data

# Keep frequently edited app code last so a code-only rebuild reuses all
# package installation, dashboard, OS, VPN and permission layers.
COPY --chown=node:node src ./src
COPY --chown=node:node tools/dot-sidecar/discord.cjs ./tools/dot-sidecar/discord.cjs

# Set commit-specific metadata after filesystem layers so releases can share them.
ARG BUILD_VERSION=dev
ARG BUILD_DATE=unknown
ENV BUILD_VERSION=$BUILD_VERSION
ENV BUILD_DATE=$BUILD_DATE

# Default CMD runs the single launcher (run.sh) with MODE=bot, which preserves
# the previous behavior (CS2 real-bot only, no selfbot token required).
# To enable the TV selfbot, set MODE=streambot or MODE=all in the run env:
#   docker run ... MODE=all <image>       # both bots
#   docker run ... MODE=streambot <image> # selfbot only
# (You may also override CMD with ["/app/run.sh"] — run.sh reads MODE from env.)
ENV MODE=bot
ENTRYPOINT ["docker-entrypoint-vpn.sh"]
CMD ["/app/run.sh"]
