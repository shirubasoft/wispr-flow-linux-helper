#!/bin/bash
# run.sh [iterations] -- drag the status pill in a throwaway headless GNOME Shell.
#
# Never test this extension in your live session: a crash in extension code
# takes gnome-shell, and with it every window, down. This starts a separate
# headless gnome-shell on a private D-Bus session, with its own settings
# (keyfile backend), data, cache and runtime dirs, loads the extension from
# this checkout plus a harness extension, opens a stand-in pill window, and
# drags the pill with a virtual pointer: away, back near home (snap), past
# each edge (clamp), over the dock, with and without Super.
#
# Output: HARNESS lines from the nested shell; exit 1 if it crashed or the
# harness did not finish. Needs gnome-shell 50, python3-gi with GTK 4.
set -u
here=$(cd "$(dirname "$0")" && pwd)
ext=$here/../../src/backend/gnome_extension
export HARNESS_ITER=${1:-30}
label=t$$
T=$(mktemp -d); trap 'rm -rf "$T" "${TMPDIR:-/tmp}/wn-$label"' EXIT
mkdir -p "$T/config/glib-2.0/settings" "$T/data/gnome-shell/extensions" "$T/cache"
cp -r "$ext" "$T/data/gnome-shell/extensions/wispr-flow-window-bridge@wispr.flow"
cp -r "$here/harness@test" "$T/data/gnome-shell/extensions/"
dock=
[[ -d /usr/share/gnome-shell/extensions/ubuntu-dock@ubuntu.com ]] && dock=", 'ubuntu-dock@ubuntu.com'"
cat > "$T/config/glib-2.0/settings/keyfile" <<KF
[org/gnome/shell]
enabled-extensions=['wispr-flow-window-bridge@wispr.flow', 'harness@test'$dock]
disable-user-extensions=false
welcome-dialog-last-shown-version='999'
KF
timeout 300 dbus-run-session -- bash "$here/inner.sh" "$T" "$label" > "$T/bus.log" 2>&1
grep -a -E 'HARNESS|signal 11|JS ERROR' "$T/shell.log" | grep -v '  mid' | cut -c1-200
grep SHELL_ "$T/bus.log"
grep -q 'HARNESS DONE' "$T/shell.log" && grep -q SHELL_ALIVE "$T/bus.log" && ! grep -aq 'JS ERROR' "$T/shell.log"
