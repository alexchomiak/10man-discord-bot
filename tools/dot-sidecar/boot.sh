#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
# A container restart can leave X sockets and PID locks in /tmp. Let Xvfb
# select a free display and report it only after its listeners are ready.
display_file=$(mktemp "$XDG_RUNTIME_DIR/display.XXXXXX")
Xvfb -displayfd 3 -screen 0 1280x800x24 -extension GLX -nolisten tcp -noreset 3>"$display_file" &
xpid=$!
for i in $(seq 1 100); do
  kill -0 "$xpid" 2>/dev/null || { echo 'Xvfb exited during startup.' >&2; exit 1; }
  [ -s "$display_file" ] && break
  sleep .1
done
number=$(cat "$display_file")
rm -f "$display_file"
case "$number" in ''|*[!0-9]*) echo 'Xvfb did not provide a display.' >&2; exit 1 ;; esac
export DISPLAY=":$number"
timeout 5 xdotool getdisplaygeometry >/dev/null || { echo 'Xvfb display failed its readiness check.' >&2; exit 1; }
dbus-update-activation-environment DISPLAY
echo "Dot display ready on $DISPLAY"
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
