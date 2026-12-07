// Drives the pill drag with a virtual pointer and logs what happened.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const ITER = parseInt(GLib.getenv('HARNESS_ITER') ?? '20', 10);
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
const now = () => GLib.get_monotonic_time();
const say = s => console.log(`HARNESS ${s}`);
const r = f => `${f.x},${f.y} ${f.width}x${f.height}`;
const bridge = () => Main.extensionManager.lookup('wispr-flow-window-bridge@wispr.flow')?.stateObj;

function statusWin() {
    for (const a of global.get_window_actors()) {
        const w = a.meta_window;
        if (w?.get_title()?.startsWith('Status|')) return w;
    }
    return null;
}
function box(w) {
    const f = w.get_frame_rect();
    const m = /^Status\|(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(w.get_title());
    const [x, y, wd, h] = m.slice(1).map(Number);
    return {x: f.x + x, y: f.y + y, width: wd, height: h};
}

export default class Harness extends Extension {
    enable() { this._run().catch(e => say(`ERROR ${e}\n${e.stack}`)); }
    disable() {}
    async _run() {
        const seat = Clutter.get_default_backend().get_default_seat();
        const ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        const kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        let w = null;
        for (let i = 0; i < 100 && !(w = statusWin()); i++) await sleep(200);
        if (!w) { say('NO_STATUS_WINDOW'); return; }
        Main.overview.hide(); await sleep(1500);
        const moveTo = (x, y) => ptr.notify_absolute_motion(now(), x, y);
        const btn = s => ptr.notify_button(now(), Clutter.BUTTON_PRIMARY, s);
        say(`start frame=${r(w.get_frame_rect())} box=${r(box(w))} bridge=${!!bridge()} state=${Main.extensionManager.lookup('wispr-flow-window-bridge@wispr.flow')?.state}`);
        const hb = box(w);
        for (let k = 0; k < 3; k++) {
            moveTo(hb.x - 300, hb.y - 300); await sleep(400);
            say(`hover-out ${k}`);
            moveTo(hb.x + hb.width / 2, hb.y + hb.height / 2); await sleep(600);
            say(`hover-in ${k} lifted=${w.get_compositor_private().get_parent() === global.top_window_group}`);
        }
        moveTo(hb.x - 300, hb.y - 300); await sleep(400);
        if (GLib.getenv('HARNESS_HOVER_ONLY')) {
            const a = w.get_compositor_private();
            a.get_parent().remove_child(a); global.window_group.add_child(a);
            for (let k = 0; k < 2; k++) {
                moveTo(hb.x - 300, hb.y - 300); await sleep(400);
                say(`unlifted-out ${k}`);
                moveTo(hb.x + hb.width / 2, hb.y + hb.height / 2); await sleep(600);
                say(`unlifted-in ${k} lifted=${a.get_parent() === global.top_window_group}`);
            }
            say('DONE'); return;
        }
        const b0 = box(w);
        const hx = b0.x + b0.width / 2, hy = b0.y + b0.height / 2;
        // Pill-centre drop targets: far away, back near home (snaps home),
        // past the bottom and side edges (clamped), exactly home.
        const targets = [[500, 300], [hx + 15, hy - 12], [1400, 1300], [hx - 20, hy + 10],
            [-200, 500], [hx, hy], [1900, 40], [hx + 30, hy - 30], [960, 1500], [40, 900]];
        for (let i = 0; i < ITER; i++) {
            const b = box(w);
            const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
            const [tx, ty] = targets[i % targets.length];
            const superDrag = i % 4 === 3;
            moveTo(cx, cy); await sleep(250);
            if (superDrag) kbd.notify_keyval(now(), 0xffeb /* Super_L */, Clutter.KeyState.PRESSED);
            btn(Clutter.ButtonState.PRESSED); await sleep(120);
            for (let s = 1; s <= 12; s++) { moveTo(cx + (tx - cx) * s / 12, cy + (ty - cy) * s / 12); await sleep(25); }
            await sleep(150);
            const [px, py, mods] = global.get_pointer();
            say(`  mid ptr=${px},${py} mods=${mods} moving=${!!bridge()?._movingStatus}`);
            btn(Clutter.ButtonState.RELEASED);
            if (superDrag) kbd.notify_keyval(now(), 0xffeb, Clutter.KeyState.RELEASED);
            await sleep(600);
            say(`iter ${i} super=${superDrag} to=${Math.round(tx)},${Math.round(ty)} frame=${r(w.get_frame_rect())} box=${r(box(w))} moving=${!!bridge()?._movingStatus}`);
            const a = w.get_compositor_private();
            const c = box(w); const pick = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, c.x + c.width / 2, c.y + c.height / 2);
            let p = pick; while (p && p !== a) p = p.get_parent();
            say(`  lifted=${a.get_parent() === global.top_window_group} pickIsPill=${p === a} pick=${pick?.constructor?.name}`);
        }
        // Hover again after the drags: the client must still get the pointer.
        await sleep(800);
        const ab = box(w);
        for (let k = 0; k < 3; k++) {
            moveTo(ab.x - 300, ab.y - 300); await sleep(400);
            say(`after-drag-out ${k}`);
            moveTo(ab.x + ab.width / 2, ab.y + ab.height / 2); await sleep(600);
            say(`after-drag-in ${k} box=${r(ab)}`);
        }
        say('DONE');
    }
}
