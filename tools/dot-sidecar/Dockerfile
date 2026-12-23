FROM debian:trixie-slim AS base
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
RUN printf '%s\n' 'path-exclude=/usr/share/man/*' 'path-exclude=/usr/share/doc/*' 'path-include=/usr/share/doc/*/copyright' > /etc/dpkg/dpkg.cfg.d/01-docs \
 && apt-get update && apt-get install -y --no-install-recommends \
 chromium chromium-sandbox ca-certificates fonts-liberation xvfb x11vnc dbus-daemon at-spi2-core python3-pyatspi python3-aiohttp pulseaudio pulseaudio-utils tini \
 && apt-get download novnc && dpkg-deb -x novnc*.deb /tmp/ui && mv /tmp/ui/usr/share/novnc /opt/novnc \
 && rm -rf /tmp/ui novnc*.deb /var/lib/apt/lists/* \
 && useradd -m -u 1000 dot && install -d -m 700 -o dot -g dot /profile
# CPU-only display. Omit Mesa DRI and LLVM in the final flattened filesystem.
RUN rm -rf /usr/lib/chromium/libVkLayer_khronos_validation.so /usr/lib/chromium/libVkICD_mock_icd.so /usr/lib/*/dri /usr/lib/*/libgallium* /usr/lib/*/libLLVM* /usr/lib/*/libz3.so* \
 && apt-get update && apt-get install -y --no-install-recommends xclip xdotool && rm -rf /var/lib/apt/lists/* \
 && install -d -m 1777 /tmp/.X11-unix && install -d -m 700 -o dot -g dot /tmp/dot-runtime
FROM scratch
LABEL io.chomirack.sidecar.description="Dot browser, call controls and two-way audio relay"
COPY --from=base / /
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
ENV HOME=/home/dot DISPLAY=:90 XDG_RUNTIME_DIR=/tmp/dot-runtime
USER dot
WORKDIR /opt/dot
COPY *.py *.sh *.html seccomp.json ./
EXPOSE 8787
ENTRYPOINT ["/usr/bin/tini","-g","--","dbus-run-session","--","sh","boot.sh"]
