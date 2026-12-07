// Wispr Flow Window Bridge — GNOME Shell extension (GNOME 45+, ESM modules).
//
// Runs inside the privileged gnome-shell process and exports a small D-Bus
// interface giving the focused window's identity plus a focus-change signal.
// This is the "Window Calls" / "Focused Window D-Bus" pattern: the built-in
// org.gnome.Shell.Introspect API is gated behind unsafe_mode on modern GNOME
// (AccessDenied to normal callers), so the Wispr Flow Linux helper bundles and
// enables this extension instead and talks to it over the session bus.
//
// Interface:
//   name      : org.wispr.flow.WindowBridge   (well-known bus name we own)
//   object    : /org/wispr/flow/WindowBridge
//   interface : org.wispr.flow.WindowBridge
//     GetFocusedWindow() -> (s)   JSON {appId,title,pid,wmClass} ("" if none)
//     GetWindowList()    -> (s)   JSON array of the same shape (normal windows)
//     FocusChanged(s)             signal carrying the focused-window JSON

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BUS_NAME = 'org.wispr.flow.WindowBridge';
const OBJECT_PATH = '/org/wispr/flow/WindowBridge';

const IFACE_XML = `
<node>
  <interface name="org.wispr.flow.WindowBridge">
    <method name="GetFocusedWindow">
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="GetWindowList">
      <arg type="s" direction="out" name="json"/>
    </method>
    <signal name="FocusChanged">
      <arg type="s" name="json"/>
    </signal>
  </interface>
</node>`;

// The focused window, or — when mutter reports none (focus on the shell /
// overview, or a session that hasn't received real input yet) — the
// most-recently-used normal, taskbar-visible window. For a dictation helper the
// MRU window is the right "where would my text go" answer when nothing holds
// keyboard focus; mirrors how the macOS/Windows helpers keep a last-active app.
function focusedOrMru() {
    const win = global.display.get_focus_window();
    if (win)
        return win;
    try {
        const ws = global.workspace_manager.get_active_workspace();
        const list = global.display.get_tab_list(Meta.TabList.NORMAL, ws);
        for (const w of list) {
            if (w && w.window_type === Meta.WindowType.NORMAL && !w.is_skip_taskbar())
                return w;
        }
    } catch (e) {}
    return null;
}

// Build the {appId,title,pid,wmClass} object for a Meta.Window, resolving the
// real .desktop app id via Shell.WindowTracker.
function windowInfo(win) {
    if (!win)
        return {appId: '', title: '', pid: 0, wmClass: ''};

    let appId = '';
    try {
        const tracker = Shell.WindowTracker.get_default();
        const app = tracker.get_window_app(win);
        if (app)
            appId = app.get_id() ?? '';
    } catch (e) {
        // get_window_app can fail transiently while a window is mapping.
    }

    let title = '';
    try {
        title = win.get_title() ?? '';
    } catch (e) {}

    let pid = 0;
    try {
        pid = win.get_pid() ?? 0;
        if (pid < 0)
            pid = 0;
    } catch (e) {}

    let wmClass = '';
    try {
        wmClass = win.get_wm_class() ?? '';
    } catch (e) {}

    return {appId, title, pid, wmClass};
}

// Wispr Flow's own auxiliary windows that are never meant to be taskbar/
// Alt-Tab entries (the dictation status pill, the in-app context menu, ...).
// Electron creates each of these with `skipTaskbar: true`, but that hint has
// no effect under native Wayland: Electron's Ozone/Wayland backend talks raw
// xdg-shell and never creates a GtkWindow, so the gtk_shell1 protocol that
// carries the skip-taskbar request to Mutter is never spoken. Mutter is left
// to assume every xdg_toplevel is an ordinary app window, so the transparent,
// click-through status pill shows up as a second, empty-looking window in the
// taskbar/Overview/Alt-Tab (issue: the pill is "always open" from the user's
// perspective). We run inside gnome-shell's own process, so we can correct
// Mutter's classification directly via Meta.Window, independent of whatever
// protocol the client did or didn't speak. The Hub (titled `Hub` before
// 1.6.1264, `Wispr Flow` since) and `Scratchpad` are the only Wispr Flow
// windows meant to be real, user-facing taskbar entries.
const WISPR_WM_CLASS = 'wispr-flow';
const WISPR_TASKBAR_TITLES = new Set(['Hub', 'Wispr Flow', 'Scratchpad']);

// Mutter made hide_from_window_list(), show_in_window_list() and set_type()
// public on Meta.Window only in 49. GNOME 45-48 have none of them, so there
// the auxiliary windows keep their taskbar/Alt-Tab/Overview entry and stay
// NORMAL, but still get every other fix below. Those versions give the
// shell no other way to hide another client's Wayland window: the
// skip-taskbar property is read-only, Meta.WaylandClient's
// hide_from_window_list() only works on a client the shell spawned itself,
// and the Shell's own filters all read that same flag, the dock's running
// apps in C (ShellApp), so patching the JS ones would leave the dock entry.
const CAN_HIDE_FROM_WINDOW_LIST =
    typeof Meta.Window.prototype.hide_from_window_list === 'function';
const CAN_SET_TYPE = typeof Meta.Window.prototype.set_type === 'function';

// Mutter refuses focus to a newly mapped window that is mostly (60%+)
// covered by "above" windows and stacks it under the focused one
// (window_would_mostly_be_covered_by_always_above_window in
// src/core/window.c). It judges cover by frame rects, so the input clip
// (see statusBox) does not help. On GNOME the status window keeps Wispr's own
// size (512x614 in 1.6.1209 to 1.6.1337, bottom-centred) so the hover
// toolbar and the toasts above the pill fit; kept above at that size it would
// take focus from anything small that maps there, wl-clipboard's surface
// included, which then waits for focus forever and hangs copy and paste. So a
// status window bigger than this drops its above state from each new
// window's creation until that window has been shown (see _onWindowCreated).
// linux-status-compact.sh in the app repo makes it 200x110 off GNOME, which
// needs none of this.
const STATUS_ABOVE_MAX_WIDTH = 256;
const STATUS_ABOVE_MAX_HEIGHT = 160;

// How long a new window may stay unshown before a big status window takes
// its above state back anyway (windows created hidden, never shown).
const MAP_PENDING_TIMEOUT_MS = 1000;

// Re-snap tolerance: skip re-positioning if we're already within this many
// pixels of the target, so our own `position-changed` handler doesn't loop
// against the move it just made.
const STATUS_POSITION_TOLERANCE = 2;

// Gap between the status window's bottom edge and the top of the dock. The
// whole window has to stay clear of the dock, not just the pill painted in
// it: dash-to-dock's intellihide shows an autohidden dock only while no
// window's frame touches the dock box, and the pill window sits above every
// other window, so any overlap keeps the dock hidden for good. The window
// itself is sized by the app (linux-status-compact.sh patch).
const STATUS_DOCK_GAP = 2;

// Height of the (Ubuntu/dash-to-dock) dock along the bottom edge of monitor
// `monitor` as drawn by GNOME Shell, 0 if no dock is there (none at all, or
// on another side, as Ubuntu's default left dock is, or on another monitor).
// The dock is Shell chrome, not a Meta.Window, so read its actors directly.
// Each dock's dashtodockContainer has its monitor in `monitor-index` and its
// side as a style class (what dock themes style too). Take the height from
// its dashtodockBox, which keeps it while autohide slides the container shut.
function bottomDockHeight(monitor) {
    let found = 0;
    const walk = (actor, inDock) => {
        if (found)
            return;
        const name = actor.get_name?.();
        if (name === 'dashtodockContainer') {
            if (actor.monitor_index !== monitor ||
                !actor.has_style_class_name('bottom'))
                return;
            inDock = true;
        } else if (inDock && name === 'dashtodockBox') {
            found = actor.height;
            return;
        }
        for (const c of actor.get_children?.() ?? [])
            walk(c, inDock);
    };
    try {
        walk(Main.layoutManager.uiGroup);
    } catch (e) {}
    return Math.round(found);
}

// The status renderer publishes the pill's painted bounding box in its title
// as "Status|x,y,w,h" (see the linux-status-shape patch in the app repo).
const STATUS_TITLE_RE = /^Status(?:\|(-?\d+),(-?\d+),(\d+),(\d+))?$/;

function isStatusTitle(title) {
    return STATUS_TITLE_RE.test(title ?? '');
}

// How often the pointer watch samples the pointer while it is near a status
// pill, and while it is not (see _pointerTick).
const POINTER_POLL_NEAR_MS = 20;
const POINTER_POLL_FAR_MS = 250;
// How far outside the status window's rect still counts as "near" it.
const POINTER_NEAR_MARGIN = 48;

// Dragging the pill. Wayland gives the app no way to move its own window, so
// Wispr's drag gesture is off on Linux (linux-disable-pill-drag.sh) and the
// extension does it instead: a left press on the pill's box that moves this
// far turns into a compositor window move (Super+drag works too). The drop
// spot is saved in STATUS_POSITION_FILE; dropping within STATUS_HOME_SNAP of
// the default bottom-centre spot goes back to the default.
const STATUS_DRAG_THRESHOLD = 6;
const STATUS_HOME_SNAP = 40;
// Keep at least this much of the window's bottom (where the pill sits) and of
// its centre (likewise) on its monitor. The pill may go over the dock and the
// top bar: its actor lives in global.top_window_group, above Shell chrome
// (see _liftStatus).
const STATUS_MIN_BOTTOM = 48;
const STATUS_MIN_SIDE = 48;
const STATUS_POSITION_FILE = GLib.build_filenamev(
    [GLib.get_user_config_dir(), 'wispr-flow-linux', 'status-position.json']);

function loadStatusPosition() {
    try {
        const [ok, bytes] = GLib.file_get_contents(STATUS_POSITION_FILE);
        if (!ok)
            return null;
        const p = JSON.parse(new TextDecoder().decode(bytes));
        if (Number.isFinite(p?.fx) && Number.isFinite(p?.fy) &&
            Number.isInteger(p?.monitor))
            return {fx: p.fx, fy: p.fy, monitor: p.monitor};
    } catch (e) {}
    return null;
}

function saveStatusPosition(pos) {
    try {
        if (!pos) {
            GLib.unlink(STATUS_POSITION_FILE);
            return;
        }
        GLib.mkdir_with_parents(GLib.path_get_dirname(STATUS_POSITION_FILE),
            0o755);
        GLib.file_set_contents(STATUS_POSITION_FILE, JSON.stringify(pos));
    } catch (e) {
        log(`wispr-flow-window-bridge: saving the pill position failed: ${e}`);
    }
}

// The status pill's published painted box in stage coordinates, or its whole
// frame when the app publishes none. The title box is relative to the frame
// origin (see _applyStatusShape), so the stage box is just frame + offset.
function statusBox(win) {
    const f = win.get_frame_rect();
    const m = STATUS_TITLE_RE.exec(win.get_title() ?? '');
    if (!m || m[1] === undefined)
        return {x: f.x, y: f.y, width: f.width, height: f.height};
    const [x, y, width, height] = m.slice(1).map(Number);
    return {x: f.x + x, y: f.y + y, width, height};
}

function rectContains(r, px, py, margin = 0) {
    return px >= r.x - margin && px < r.x + r.width + margin &&
        py >= r.y - margin && py < r.y + r.height + margin;
}

// Make Clutter re-pick the actor under the pointer. Its pointer delivery
// caches the last pick, so a changed clip on the status window does not take
// effect until something invalidates that cache; turning an actor (and every
// reactive descendant, the surface actor included) non-reactive does, and
// turning it straight back on leaves it as it was.
function forceRepick(actor) {
    const flipped = [];
    const walk = a => {
        if (a.reactive) {
            a.reactive = false;
            flipped.push(a);
        }
        for (const c of a.get_children())
            walk(c);
    };
    walk(actor);
    for (const a of flipped)
        a.reactive = true;
}

export default class WindowBridgeExtension extends Extension {
    enable() {
        // Wispr windows we changed -> their state before we touched them, and
        // every signal we connected on a window, so disable() can put back
        // exactly what Mutter had and leave nothing running behind it.
        this._auxSaved = new Map();
        this._winSignals = new Map();
        this._aboveWatched = new Set();
        this._statusWired = new Set();
        this._idleIds = new Set();
        // New windows not shown yet -> {ids, timeoutId}; see _onWindowCreated.
        this._mapPending = new Map();
        // Pill dragging: see _trackPillDrag and _onGrabOpEnd.
        this._statusPos = loadStatusPosition();
        this._buttonDown = false;
        this._press = null;
        this._movingStatus = null;
        this._enabled = true;
        const relift = () => this._statusWins.forEach(w => this._liftStatus(w));
        this._liftSignals = [
            [Main.overview, Main.overview.connect('showing', relift)],
            [Main.overview, Main.overview.connect('hidden', relift)],
            [Main.sessionMode, Main.sessionMode.connect('updated', relift)],
        ];
        this._grabBeginId = global.display.connect('grab-op-begin',
            (_d, w) => this._onGrabOpBegin(w));
        this._grabEndId = global.display.connect('grab-op-end',
            (_d, w) => this._onGrabOpEnd(w));
        this._createdId = global.display.connect('window-created',
            (_d, w) => this._onWindowCreated(w));

        // Must exist before the sweep below wires an already-open status pill.
        this._statusWins = new Set();
        this._clickThroughSaved = new WeakMap();

        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
        this._dbusImpl.export(Gio.DBus.session, OBJECT_PATH);
        this._ownerId = Gio.bus_own_name_on_connection(
            Gio.DBus.session,
            BUS_NAME,
            Gio.BusNameOwnerFlags.REPLACE,
            null,
            null
        );

        // Track the focused window so we can also fire FocusChanged on title
        // changes of the currently-focused window (mirrors macOS/Windows which
        // surface title updates as focus updates).
        this._focusWindow = null;
        this._titleId = 0;

        this._focusChangedId = global.display.connect(
            'notify::focus-window',
            () => this._onFocusChanged()
        );

        // Seed the title-watch on whatever already has focus.
        this._onFocusChanged();

        // Hide Wispr Flow's non-taskbar windows from the taskbar/Alt-Tab/
        // Overview. `map` (not `window-created`) because wm_class/title are
        // not reliably populated yet at creation time -- they're set by the
        // point the compositor maps the surface.
        this._mapId = global.window_manager.connect('map', (_wm, actor) =>
            this._hideIfAuxiliary(actor.meta_window)
        );
        // Catch anything already mapped before we were enabled (e.g. this
        // extension re-enabling mid-session after a GNOME Shell restart).
        global.get_window_actors().forEach(a =>
            this._hideIfAuxiliary(a.meta_window)
        );

        // Let clicks through the status pill while a fullscreen app is up.
        const rescan = () => this._statusWins.forEach(w => this._updateClickThrough(w));
        this._clickThroughSignals = [];
        for (const [obj, name] of [
            [global.display, 'in-fullscreen-changed'],
            [global.display, 'notify::focus-window'],
            [global.window_manager, 'map'],
            [global.window_manager, 'destroy'],
            [global.window_manager, 'minimize'],
            [global.window_manager, 'unminimize'],
            [global.window_manager, 'size-changed'],
            [global.window_manager, 'switch-workspace'],
        ])
            this._clickThroughSignals.push([obj, obj.connect(name, rescan)]);

        // Keep the pill's clip honest for real pointer delivery.
        this._pointerInBox = new Map();
        this._pointerTimerId = 0;
        this._handBackId = 0;
        this._schedulePointerWatch(POINTER_POLL_FAR_MS);
    }

    // Clutter honours the status window's clip when it picks, but real pointer
    // delivery keeps using its last pick until the pointer leaves the whole
    // window's rect. So once the pointer has been on the pill the transparent
    // part of the window still swallows hover and clicks meant for the window
    // beneath, and when the box grows (a card or tooltip appears) the window
    // beneath keeps the pointer and the card's buttons get no clicks. On every
    // crossing of the published box, force a re-pick: of the status window
    // when the pointer leaves the box, of the window under it when the pointer
    // enters. Mutter delivers Wayland pointer motion without a stage signal an
    // extension can hook, so poll the pointer: fast while it is near a pill,
    // slowly otherwise. (wispr-flow-linux/wispr-flow-linux#159, item 2.)
    _schedulePointerWatch(ms) {
        this._pointerPollMs = ms;
        this._pointerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            let next = POINTER_POLL_FAR_MS;
            try {
                next = this._pointerTick();
            } catch (e) {}
            if (next === this._pointerPollMs)
                return GLib.SOURCE_CONTINUE;
            this._schedulePointerWatch(next);
            return GLib.SOURCE_REMOVE;
        });
    }

    _pointerTick() {
        const [px, py, mods] = global.get_pointer();
        this._trackPillDrag(px, py,
            (mods & Clutter.ModifierType.BUTTON1_MASK) !== 0);
        let near = false;
        for (const win of this._statusWins) {
            const actor = win.get_compositor_private();
            // Hidden, or click-through for a fullscreen app (nothing to pick).
            if (!actor || win.minimized || !actor.visible ||
                this._clickThroughSaved.has(win)) {
                this._pointerInBox.delete(win);
                continue;
            }
            const frame = win.get_frame_rect();
            if (rectContains(frame, px, py, POINTER_NEAR_MARGIN))
                near = true;
            const inside = rectContains(statusBox(win), px, py);
            const before = this._pointerInBox.get(win);
            this._pointerInBox.set(win, inside);
            // Outside the window's rect the pick is not cached on it.
            if (before === undefined || before === inside ||
                !rectContains(frame, px, py))
                continue;
            if (inside) {
                const below = this._windowActorAt(px, py, win);
                if (below)
                    forceRepick(below);
            } else {
                forceRepick(actor);
            }
        }
        return near ? POINTER_POLL_NEAR_MS : POINTER_POLL_FAR_MS;
    }

    // Turn a left press on a pill that moves past STATUS_DRAG_THRESHOLD into
    // a compositor move of its window. The pointer watch samples the button
    // state, since a Wayland client's input never reaches the shell's actors.
    _trackPillDrag(px, py, down) {
        const wasDown = this._buttonDown;
        this._buttonDown = down;
        if (!down) {
            this._press = null;
            return;
        }
        if (!wasDown) {
            // A fresh press: only one that starts on a pill can drag it.
            this._press = null;
            for (const win of this._statusWins) {
                const actor = win.get_compositor_private();
                if (!actor || win.minimized || !actor.visible ||
                    this._clickThroughSaved.has(win))
                    continue;
                if (rectContains(statusBox(win), px, py)) {
                    this._press = {win, x: px, y: py};
                    break;
                }
            }
            return;
        }
        const press = this._press;
        if (!press || this._movingStatus ||
            Math.hypot(px - press.x, py - press.y) < STATUS_DRAG_THRESHOLD)
            return;
        this._press = null;
        try {
            const backend = global.stage.get_context().get_backend();
            press.win.begin_grab_op(Meta.GrabOp.MOVING,
                backend.get_pointer_sprite(global.stage),
                global.get_current_time(),
                new Graphene.Point({x: press.x, y: press.y}));
        } catch (e) {
            log(`wispr-flow-window-bridge: starting the pill drag failed: ${e}`);
        }
    }

    _onGrabOpBegin(win) {
        if (this._statusWins.has(win))
            this._movingStatus = win;
    }

    // Keep the pill's actor in global.top_window_group, above Shell chrome
    // (the dock, the top bar), so it can be dropped over them. Back in
    // global.window_group while the screen is locked or the overview is up,
    // so it never shows over the lock screen and stays out of the overview.
    _liftStatus(win) {
        try {
            const actor = win.get_compositor_private();
            const parent = actor?.get_parent();
            if (!parent)
                return;
            const lift = this._enabled && !Main.sessionMode.isLocked &&
                !Main.overview.visible;
            const target = lift ? global.top_window_group : global.window_group;
            if (parent === target)
                return;
            parent.remove_child(actor);
            target.add_child(actor);
        } catch (e) {
            log(`wispr-flow-window-bridge: restacking the pill failed: ${e}`);
        }
    }

    // A move of the pill ended (ours or Super+drag): keep it where it was
    // dropped, or go back to the default spot when dropped near it.
    //
    // Nothing here may move a window. grab-op-end is emitted while Mutter is
    // still tearing the drag down, and calling move_frame() on the dragged
    // window from inside it segfaulted gnome-shell 50.1 (2026-12-07, the
    // whole session went with it). Only read and save the drop position
    // here; the re-pin runs from an idle callback once the grab is gone.
    _onGrabOpEnd(win) {
        if (!win || win !== this._movingStatus) {
            // Pins skipped while another window was dragged catch up here.
            this._repinWhenIdle();
            return;
        }
        try {
            const frame = win.get_frame_rect();
            const monitor = win.get_monitor();
            const {homeX, homeY} = this._statusHome(win, monitor);
            if (Math.abs(frame.x - homeX) <= STATUS_HOME_SNAP &&
                Math.abs(frame.y - homeY) <= STATUS_HOME_SNAP) {
                this._statusPos = null;
            } else {
                const mon = global.display.get_monitor_geometry(monitor);
                this._statusPos = {
                    fx: (frame.x + frame.width / 2 - mon.x) / mon.width,
                    fy: (frame.y + frame.height - mon.y) / mon.height,
                    monitor,
                };
            }
            saveStatusPosition(this._statusPos);
        } catch (e) {}
        // _movingStatus stays set until the idle runs, so the pin and the
        // pointer tick leave the dropped window alone until then.
        this._repinWhenIdle();
    }

    // Re-pin every pill once the current grab has been torn down.
    _repinWhenIdle() {
        if (this._repinId)
            return;
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleIds.delete(id);
            this._repinId = 0;
            if (!global.display.is_grabbed?.())
                this._movingStatus = null;
            this._statusWins.forEach(w => this._pinStatusBottomCenter(w));
            return GLib.SOURCE_REMOVE;
        });
        this._repinId = id;
        this._idleIds.add(id);
    }

    // Topmost window actor other than `except` showing at (px, py).
    _windowActorAt(px, py, except) {
        const ws = global.workspace_manager.get_active_workspace();
        const actors = global.get_window_actors();
        for (let i = actors.length - 1; i >= 0; i--) {
            const a = actors[i];
            const w = a.meta_window;
            if (!w || w === except || w.minimized || !a.visible)
                continue;
            if (!w.located_on_workspace(ws))
                continue;
            if (rectContains(w.get_frame_rect(), px, py))
                return a;
        }
        return null;
    }

    _isStatusWindow(win) {
        try {
            return win?.get_wm_class() === WISPR_WM_CLASS &&
                isStatusTitle(win.get_title());
        } catch (e) {
            return false;
        }
    }

    _pointerOnStatus(win) {
        const [px, py] = global.get_pointer();
        return rectContains(statusBox(win), px, py);
    }

    // The status window is sticky and kept above, so whenever Mutter picks a
    // default focus (a window minimized or closed, a workspace switch) it
    // picks the invisible-looking pill, and typing goes nowhere. When the pill
    // gets focus without the pointer on it, hand focus to the most recently
    // used window on the active workspace instead; a click on the pill keeps
    // it, so its popups still open in front. Deferred: Mutter is mid focus
    // change when it notifies. (wispr-flow-linux/wispr-flow-linux#159, item 1.)
    _maybeHandBackFocus(win) {
        if (this._handBackId || !this._isStatusWindow(win))
            return;
        if (this._pointerOnStatus(win))
            return;
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleIds.delete(id);
            this._handBackId = 0;
            try {
                if (global.display.get_focus_window() !== win ||
                    this._pointerOnStatus(win))
                    return GLib.SOURCE_REMOVE;
                const time = global.get_current_time();
                const target = this._mruWindow(win);
                if (target)
                    target.activate(time);
                else
                    global.display.unset_input_focus?.(time);
            } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
        this._handBackId = id;
        this._idleIds.add(id);
    }

    _mruWindow(except) {
        const ws = global.workspace_manager.get_active_workspace();
        for (const w of global.display.get_tab_list(Meta.TabList.NORMAL, ws)) {
            if (!w || w === except || w.minimized || w.is_skip_taskbar())
                continue;
            if (this._isStatusWindow(w))
                continue;
            return w;
        }
        return null;
    }

    // While a fullscreen window is showing on the pill's monitor, make the
    // pill's window click-through so clicks reach that app instead.
    //
    // The status window is a real toplevel (Wayland has no input-transparent
    // overlay for a client to ask for, and its click-through hit test does not
    // work there), and it is larger than the pill it draws. A click anywhere in
    // it focuses it, so the fullscreen app loses focus -- and apps that
    // minimize on focus loss (Wine/Proton games such as Genshin Impact) drop
    // out of fullscreen. Marking the actor non-reactive removes it from
    // Clutter's pointer picking, so the pointer lands on the window beneath.
    // It has to be applied to the window actor AND all its descendants: setting
    // it on the actor alone leaves the surface actor pickable. (Verified on
    // GNOME 50 / mutter 18 by picking at the window centre in a headless
    // shell: window -> actor only: still window -> actor+children: background.)
    // The hover-only UI (globe button, tooltip) is unavailable meanwhile;
    // push-to-talk itself is keyboard-driven and unaffected.

    // True if a normal, non-Wispr fullscreen window is visible on `monitor` in
    // the active workspace.
    _fullscreenWindowOn(monitor) {
        const ws = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors()) {
            const w = actor.meta_window;
            if (!w || w.window_type !== Meta.WindowType.NORMAL || w.minimized)
                continue;
            if (w.get_wm_class() === WISPR_WM_CLASS)
                continue;
            if (w.get_monitor() !== monitor || !w.located_on_workspace(ws))
                continue;
            if (w.is_fullscreen())
                return true;
        }
        return false;
    }

    _updateClickThrough(win) {
        try {
            const actor = win.get_compositor_private();
            if (!actor)
                return;
            const through = this._fullscreenWindowOn(win.get_monitor());
            const saved = this._clickThroughSaved.get(win);
            if (through && !saved) {
                // Remember each actor's own value so we restore exactly what
                // Mutter set (some children, e.g. shadows, are never reactive).
                const state = new Map();
                const walk = a => {
                    state.set(a, a.reactive);
                    a.reactive = false;
                    for (const c of a.get_children())
                        walk(c);
                };
                walk(actor);
                this._clickThroughSaved.set(win, state);
            } else if (!through && saved) {
                this._restoreClickThrough(win);
            }
        } catch (e) {
            // Window can vanish mid-call; nothing to clean up either way.
        }
    }

    // Restrict the pill window's painted AND pointer-pickable area to the pill.
    //
    // The status window is larger than the pill it draws, and a Wayland client
    // cannot shape its own input area (Electron's setShape is a no-op there),
    // so without this the empty part of the window swallows hover and clicks
    // meant for whatever is underneath. Clutter's actor clip applies to
    // picking as well as painting, so clipping the window actor to the pill's
    // box makes everything outside it fall through to the window below.
    // (Verified on GNOME 50 / mutter 18: inside the clip the pointer hits the
    // window, outside it hits what is beneath, removing the clip restores it.)
    // No published box (unpatched app, or title not yet set) -> no clip.
    _applyStatusShape(win) {
        try {
            const actor = win.get_compositor_private();
            if (!actor)
                return;
            const m = STATUS_TITLE_RE.exec(win.get_title() ?? '');
            if (!m || m[1] === undefined) {
                actor.remove_clip();
                return;
            }
            const [x, y, w, h] = m.slice(1).map(Number);
            // Actor space starts at the buffer origin, which can differ from
            // the frame origin when the client draws its own shadow/borders.
            const f = win.get_frame_rect();
            const b = win.get_buffer_rect();
            actor.set_clip(x + (f.x - b.x), y + (f.y - b.y), w, h);
        } catch (e) {
            // Window can vanish mid-call; nothing to clean up either way.
        }
    }

    _restoreClickThrough(win) {
        const state = this._clickThroughSaved?.get(win);
        if (!state)
            return;
        this._clickThroughSaved.delete(win);
        for (const [actor, reactive] of state) {
            try {
                actor.reactive = reactive;
            } catch (e) {
                // Actor destroyed since we recorded it.
            }
        }
    }

    // Excludes win from the taskbar/Alt-Tab/Overview switcher if it is one of
    // Wispr Flow's auxiliary windows, and corrects its window type so it
    // actually behaves like the overlay it's meant to be. Idempotent and safe
    // to call repeatedly (each of these calls is a no-op on a window already
    // in the target state, and the pre-change state is recorded only once),
    // so the `map` handler, the title watch and the enable()-time sweep can
    // all call it unconditionally.
    _hideIfAuxiliary(win) {
        if (!win)
            return;
        try {
            if (win.get_wm_class() !== WISPR_WM_CLASS)
                return;
            // The title (and possibly other window properties) may not be
            // populated yet at `map` time -- Electron sets the OS-level
            // window title from the loaded page's <title>, which can lag the
            // surface actually mapping. Retry once the title lands instead of
            // silently mis-classifying a not-yet-titled window as one of the
            // real taskbar windows (empty string is never in
            // WISPR_TASKBAR_TITLES, so an untitled window is treated as
            // auxiliary until its title says otherwise, and is restored then).
            if (!this._winSignals.has(win)) {
                this._connectWin(win, 'notify::title', () =>
                    this._hideIfAuxiliary(win)
                );
                this._connectWin(win, 'unmanaged', () =>
                    this._forgetWindow(win)
                );
            }
            if (WISPR_TASKBAR_TITLES.has(win.get_title() ?? '')) {
                this._restoreWindow(win);
                return;
            }
            if (!this._auxSaved.has(win)) {
                this._auxSaved.set(win, {
                    type: win.get_window_type(),
                    above: win.is_above(),
                    sticky: win.is_on_all_workspaces(),
                    skipTaskbar: win.is_skip_taskbar(),
                });
            }
            // This sets the flag behind both is_skip_taskbar() and the
            // read-only `skip-taskbar` property the Overview reads.
            if (CAN_HIDE_FROM_WINDOW_LIST)
                win.hide_from_window_list();
            // Wispr Flow's overlay windows are already asked (from the
            // Electron side) to appear on every workspace; Wayland ignores
            // that request for the same reason it ignores skip-taskbar, so
            // mirror it here too rather than leaving the pill workspace-
            // bound.
            win.stick();
            // Electron's `type: "toolbar"` BrowserWindow option is X11-only
            // and does nothing on Wayland, so Mutter classifies the pill as
            // an ordinary Meta.WindowType.NORMAL toplevel. A NORMAL window's
            // always-on-top state is still subject to Mutter's normal
            // focus/stacking rules, so the "always on top" status pill can
            // end up rendered *behind* whatever window has focus -- from the
            // user's perspective, the push-to-talk indicator never appears.
            // UTILITY windows are stacked/raised independently of focus
            // changes to the main application, matching what this window
            // actually is.
            if (CAN_SET_TYPE)
                win.set_type(Meta.WindowType.UTILITY);
            // Only the status pill is kept above other windows. The other
            // auxiliary windows (the work-area-sized context menu overlay)
            // would take focus from every new window under them, and a
            // misclassified main window would sit on top of everything.
            if (isStatusTitle(win.get_title()) &&
                !this._aboveWatched.has(win)) {
                this._aboveWatched.add(win);
                this._connectWin(win, 'size-changed', () =>
                    this._updateStatusAbove(win)
                );
                // Deferred: an above state set while the window is still
                // mapping does not stick.
                const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._idleIds.delete(id);
                    this._updateStatusAbove(win);
                    return GLib.SOURCE_REMOVE;
                });
                this._idleIds.add(id);
            }

            // The dictation status pill specifically: pin it bottom-center.
            // Wispr's own dock-edge placement code (and its drag-to-reposition
            // feature) both work by asking Electron to move the BrowserWindow
            // to an absolute (x, y) -- a request the base Wayland xdg_toplevel
            // protocol has no way to carry at all (unlike X11, a Wayland
            // client cannot place its own top-level window on screen; only
            // the compositor can). Under native Wayland, Mutter silently
            // accepts the surface and applies its own placement heuristic
            // instead, which is what puts the pill wherever it lands rather
            // than bottom-center, and why dragging it visibly does nothing.
            // We're inside gnome-shell itself, so we CAN move it via
            // Meta.Window -- the only place in the stack with the authority
            // to position a toplevel Wayland surface. Dragging still won't
            // work (there's no client-side move on Wayland), but this keeps
            // the pill where it's meant to live.
            // The context menu (language picker etc.) is a transparent
            // overlay the app sizes to the whole work area and draws the menu
            // inside at pill-relative coordinates; it only lines up if the
            // window sits exactly at the work-area origin, which Wayland won't
            // let the app enforce itself.
            const title = win.get_title() ?? '';
            if ((title === 'Context Menu' || title === 'Flow Context Menu') &&
                !this._statusWired.has(win)) {
                this._statusWired.add(win);
                const pin = () => {
                    try {
                        const a = win.get_work_area_current_monitor();
                        const r = win.get_frame_rect();
                        if (r.x !== a.x || r.y !== a.y)
                            win.move_frame(true, a.x, a.y);
                    } catch (e) {}
                };
                pin();
                this._connectWin(win, 'position-changed', pin);
                this._connectWin(win, 'size-changed', pin);
            }
            if (isStatusTitle(win.get_title()) && !this._statusWired.has(win)) {
                this._statusWired.add(win);
                this._pinStatusBottomCenter(win);
                this._liftStatus(win);
                this._connectWin(win, 'position-changed', () =>
                    this._pinStatusBottomCenter(win)
                );
                this._connectWin(win, 'size-changed', () =>
                    this._pinStatusBottomCenter(win)
                );
                this._statusWins.add(win);
                this._connectWin(win, 'unmanaged', () => {
                    this._statusWins.delete(win);
                    this._pointerInBox?.delete(win);
                });
                // Re-evaluate if the pill lands on a different monitor.
                this._connectWin(win, 'position-changed', () =>
                    this._updateClickThrough(win)
                );
                this._updateClickThrough(win);
                // The renderer publishes the pill's painted box in the title.
                this._connectWin(win, 'notify::title', () =>
                    this._applyStatusShape(win)
                );
                this._applyStatusShape(win);
            }
        } catch (e) {
            // Window can vanish mid-call (closed while we're inspecting it);
            // nothing to clean up either way.
        }
    }

    // Keep the status pill above other windows while its window is small
    // enough not to trip Mutter's focus refusal (see STATUS_ABOVE_MAX_WIDTH),
    // and drop it back to the normal layer while it is not. Without the
    // compact-window patch the pill can then sit behind the focused window,
    // which is the lesser problem.
    _updateStatusAbove(win) {
        try {
            const saved = this._auxSaved.get(win);
            // Gone, retitled as a real window, or above on its own already.
            if (!saved || saved.above)
                return;
            const {width, height} = win.get_frame_rect();
            const small = width <= STATUS_ABOVE_MAX_WIDTH &&
                height <= STATUS_ABOVE_MAX_HEIGHT;
            const want = small || this._mapPending.size === 0;
            if (want && !win.is_above())
                win.make_above();
            else if (!want && win.is_above())
                win.unmake_above();
        } catch (e) {
            // Window can vanish mid-call; nothing to clean up either way.
        }
    }

    // A window was created: Mutter decides whether it takes focus when it is
    // first shown (see STATUS_ABOVE_MAX_WIDTH), so a big status window gives
    // up its above state until then. 'shown' is emitted after that decision.
    _onWindowCreated(win) {
        if (!win || this._mapPending.has(win) || this._statusWins.has(win))
            return;
        const entry = {ids: [], timeoutId: 0};
        const done = () => this._endMapPending(win);
        try {
            entry.ids.push(win.connect('shown', done));
            entry.ids.push(win.connect('unmanaged', done));
        } catch (e) {
            return;
        }
        entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            MAP_PENDING_TIMEOUT_MS, () => {
                entry.timeoutId = 0;
                done();
                return GLib.SOURCE_REMOVE;
            });
        this._mapPending.set(win, entry);
        this._aboveWatched.forEach(w => this._updateStatusAbove(w));
    }

    _dropMapPending(win) {
        const entry = this._mapPending.get(win);
        if (!entry)
            return false;
        this._mapPending.delete(win);
        for (const id of entry.ids) {
            try {
                win.disconnect(id);
            } catch (e) {}
        }
        if (entry.timeoutId)
            GLib.source_remove(entry.timeoutId);
        return true;
    }

    _endMapPending(win) {
        if (!this._dropMapPending(win))
            return;
        // Deferred, out of meta_window_show and its focus and stacking.
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleIds.delete(id);
            this._aboveWatched.forEach(w => this._updateStatusAbove(w));
            return GLib.SOURCE_REMOVE;
        });
        this._idleIds.add(id);
    }

    // The work area of `monitor` and the default (bottom-centre) frame
    // origin there for the status window, plus the lowest its bottom may go.
    _statusHome(win, monitor) {
        const area = global.workspace_manager.get_active_workspace()
            .get_work_area_for_monitor(monitor);
        const {width, height} = win.get_frame_rect();
        const mon = global.display.get_monitor_geometry(monitor);
        // A fixed dock is outside the work area already; an autohiding
        // one is not, so keep clear of its box as well.
        const maxBottom = Math.min(area.y + area.height,
            mon.y + mon.height - bottomDockHeight(monitor)) - STATUS_DOCK_GAP;
        return {
            area, maxBottom,
            homeX: Math.round(area.x + (area.width - width) / 2),
            homeY: Math.round(maxBottom - height),
        };
    }

    // Put the status window where the user dropped it (see _onGrabOpEnd),
    // kept inside the work area, or at the bottom centre by default.
    _pinStatusBottomCenter(win) {
        try {
            if (win.is_destroyed?.() || win === this._movingStatus)
                return;
            // Never move a window while any grab is in progress (see
            // _onGrabOpEnd); the next pin after it ends puts the pill right.
            if (global.display.is_grabbed?.())
                return;
            const rect = win.get_frame_rect();
            const {width, height} = rect;
            const pos = this._statusPos;
            const monitor = pos && pos.monitor < global.display.get_n_monitors()
                ? pos.monitor : win.get_monitor();
            const {homeX, homeY} = this._statusHome(win, monitor);
            let x = homeX, y = homeY;
            if (pos) {
                const mon = global.display.get_monitor_geometry(monitor);
                const cx = Math.min(Math.max(mon.x + pos.fx * mon.width,
                    mon.x + STATUS_MIN_SIDE),
                mon.x + mon.width - STATUS_MIN_SIDE);
                const bottom = Math.min(Math.max(mon.y + pos.fy * mon.height,
                    mon.y + STATUS_MIN_BOTTOM), mon.y + mon.height);
                x = Math.round(cx - width / 2);
                y = Math.round(bottom - height);
            }
            if (
                Math.abs(rect.x - x) <= STATUS_POSITION_TOLERANCE &&
                Math.abs(rect.y - y) <= STATUS_POSITION_TOLERANCE
            )
                return;
            win.move_frame(true, x, y);
        } catch (e) {
            // Window can vanish mid-call; nothing to clean up either way.
        }
    }

    // Undo everything _hideIfAuxiliary changed on win, back to the state
    // recorded before the first change.
    _restoreWindow(win) {
        const saved = this._auxSaved.get(win);
        if (!saved)
            return;
        this._auxSaved.delete(win);
        try {
            if (!saved.above && win.is_above())
                win.unmake_above();
            if (!saved.sticky && win.is_on_all_workspaces())
                win.unstick();
            if (CAN_SET_TYPE)
                win.set_type(saved.type);
            if (CAN_HIDE_FROM_WINDOW_LIST && !saved.skipTaskbar)
                win.show_in_window_list();
        } catch (e) {
            // Window destroyed since we recorded it.
        }
    }

    _connectWin(win, name, fn) {
        let ids = this._winSignals.get(win);
        if (!ids) {
            ids = [];
            this._winSignals.set(win, ids);
        }
        ids.push(win.connect(name, fn));
    }

    _disconnectWin(win) {
        for (const id of this._winSignals.get(win) ?? []) {
            try {
                win.disconnect(id);
            } catch (e) {}
        }
        this._winSignals.delete(win);
    }

    _forgetWindow(win) {
        this._disconnectWin(win);
        this._auxSaved.delete(win);
        this._aboveWatched.delete(win);
        this._statusWired.delete(win);
    }

    disable() {
        this._enabled = false;
        for (const [obj, id] of this._liftSignals ?? [])
            obj.disconnect(id);
        this._liftSignals = [];
        this._statusWins?.forEach(w => this._liftStatus(w));
        for (const k of ['_grabBeginId', '_grabEndId']) {
            if (this[k])
                global.display.disconnect(this[k]);
            this[k] = 0;
        }
        this._press = null;
        this._movingStatus = null;
        if (this._createdId) {
            global.display.disconnect(this._createdId);
            this._createdId = 0;
        }
        for (const w of [...(this._mapPending?.keys() ?? [])])
            this._dropMapPending(w);
        if (this._mapId) {
            global.window_manager.disconnect(this._mapId);
            this._mapId = 0;
        }
        if (this._focusChangedId) {
            global.display.disconnect(this._focusChangedId);
            this._focusChangedId = 0;
        }
        for (const [obj, id] of this._clickThroughSignals ?? [])
            obj.disconnect(id);
        this._clickThroughSignals = [];
        this._statusWins?.forEach(w => {
            this._restoreClickThrough(w);
            try {
                w.get_compositor_private()?.remove_clip();
            } catch (e) {}
        });
        this._statusWins?.clear();
        if (this._pointerTimerId) {
            GLib.source_remove(this._pointerTimerId);
            this._pointerTimerId = 0;
        }
        this._pointerInBox?.clear();
        this._handBackId = 0;
        this._repinId = 0;
        for (const id of this._idleIds ?? [])
            GLib.source_remove(id);
        this._idleIds?.clear();
        // Lower, unstick and re-list every window we changed, so turning the
        // extension off undoes it without restarting Wispr Flow.
        for (const w of [...(this._auxSaved?.keys() ?? [])])
            this._restoreWindow(w);
        for (const w of [...(this._winSignals?.keys() ?? [])])
            this._disconnectWin(w);
        this._aboveWatched?.clear();
        this._statusWired?.clear();
        this._disconnectTitle();
        this._focusWindow = null;

        if (this._ownerId) {
            Gio.bus_unown_name(this._ownerId);
            this._ownerId = 0;
        }
        if (this._dbusImpl) {
            this._dbusImpl.unexport();
            this._dbusImpl = null;
        }
    }

    _disconnectTitle() {
        if (this._titleId && this._focusWindow) {
            try {
                this._focusWindow.disconnect(this._titleId);
            } catch (e) {}
        }
        this._titleId = 0;
    }

    _onFocusChanged() {
        const win = global.display.get_focus_window();

        if (win)
            this._maybeHandBackFocus(win);

        // Re-arm the title watcher on the newly focused window.
        if (win !== this._focusWindow) {
            this._disconnectTitle();
            this._focusWindow = win;
            if (win) {
                this._titleId = win.connect('notify::title', () =>
                    this._emitFocus()
                );
            }
        }

        this._emitFocus();
    }

    _emitFocus() {
        if (!this._dbusImpl)
            return;
        const json = JSON.stringify(windowInfo(focusedOrMru()));
        this._dbusImpl.emit_signal(
            'FocusChanged',
            new GLib.Variant('(s)', [json])
        );
    }

    // D-Bus method: focused window identity as JSON (MRU fallback when none).
    GetFocusedWindow() {
        return JSON.stringify(windowInfo(focusedOrMru()));
    }

    // D-Bus method: all normal, taskbar-visible windows as a JSON array. The
    // skip_taskbar filter drops docks/OSDs and — importantly — the helper's own
    // wl-copy clipboard surfaces (which map as titled "wl-clipboard" windows when
    // the in-process ext-data-control path is unavailable, e.g. on mutter), so
    // they don't pollute GetRunningApps. Matches the KWin script's filter.
    GetWindowList() {
        const out = [];
        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (!win)
                continue;
            if (win.window_type !== Meta.WindowType.NORMAL)
                continue;
            if (win.is_skip_taskbar())
                continue;
            const info = windowInfo(win);
            // Drop windows with no real application identity: the Shell assigns a
            // synthetic "window:N" app id and an empty wmClass to surfaces with no
            // .desktop file — e.g. the helper's own wl-copy clipboard surfaces on
            // mutter (which has no ext-data-control). Real apps set a wmClass.
            if (info.wmClass === '' && info.appId.startsWith('window:'))
                continue;
            out.push(info);
        }
        return JSON.stringify(out);
    }
}
