#!/bin/bash
# Runs inside dbus-run-session: a headless gnome-shell plus the fake pill.
T=$1; label=$2
export GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME=$T/config XDG_DATA_HOME=$T/data XDG_CACHE_HOME=$T/cache
unset DISPLAY WAYLAND_DISPLAY
mkdir -p -m 700 $T/run; ln -sfn $T/run "${TMPDIR:-/tmp}/wn-$label"; export XDG_RUNTIME_DIR="${TMPDIR:-/tmp}/wn-$label"
gnome-shell --headless --wayland --no-x11 --virtual-monitor 1920x1080 --wayland-display "wispr-nested-$label" > "$T/shell.log" 2>&1 &
shell=$!
for i in $(seq 1 100); do [[ -S $XDG_RUNTIME_DIR/wispr-nested-$label ]] && break; sleep 0.2; done
if [[ -n ${NESTED_BG:-} ]]; then
  WAYLAND_DISPLAY="wispr-nested-$label" GDK_BACKEND=wayland python3 -I "$(dirname "$0")/fake-bg.py" > "$T/bg.log" 2>&1 & bg=$!
  sleep 2
fi
WAYLAND_DISPLAY="wispr-nested-$label" GDK_BACKEND=wayland ${NESTED_CLIENT:-python3 -I "$(dirname "$0")/fake-status.py"} > "$T/client.log" 2>&1 &
client=$!
for i in $(seq 1 600); do
  grep -q -E 'HARNESS (DONE|ERROR|NO_STATUS)' "$T/shell.log" && break
  kill -0 $shell 2>/dev/null || break
  sleep 0.2
done
if kill -0 $shell 2>/dev/null; then echo "SHELL_ALIVE"; else wait $shell; echo "SHELL_EXITED rc=$?"; fi
kill $client 2>/dev/null; kill ${bg:-} 2>/dev/null; kill $shell 2>/dev/null; sleep 1; kill -9 $shell 2>/dev/null
