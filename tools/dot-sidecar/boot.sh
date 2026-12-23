#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
Xvfb "$DISPLAY" -screen 0 1280x800x24 -extension GLX -nolisten tcp -noreset &
for i in $(seq 1 50); do [ -S /tmp/.X11-unix/X90 ] && break; sleep .1; done
pulseaudio -n --daemonize=yes --exit-idle-time=-1 --use-pid-file=no \
  -L module-native-protocol-unix \
  -L 'module-null-sink sink_name=mic_in rate=48000 channels=1' \
  -L 'module-null-sink sink_name=dot_out rate=48000 channels=1' \
  -L 'module-remap-source master=mic_in.monitor source_name=dot_mic'
pactl set-default-source dot_mic
pactl set-default-sink dot_out
export ACCESSIBILITY_ENABLED=1 GTK_MODULES=gail:atk-bridge
python3 -c "import pyatspi; pyatspi.Registry.getDesktop(0).childCount"
exec python3 keys.py serve
