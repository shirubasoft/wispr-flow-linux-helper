# A stand-in for Wispr's status window: same wm class and title shape.
import sys, gi
gi.require_version('Gtk', '4.0')
from gi.repository import GLib, Gtk
GLib.set_prgname('wispr-flow')
def activate(app):
    w = Gtk.Window(application=app, title='Status|220,580,72,32', decorated=False)
    w.set_default_size(512, 614)
    m = Gtk.EventControllerMotion()
    m.connect('enter', lambda c, x, y: print(f'CLIENT enter {x:.0f},{y:.0f}', flush=True))
    m.connect('leave', lambda c: print('CLIENT leave', flush=True))
    w.add_controller(m)
    w.present()
app = Gtk.Application()
app.connect('activate', activate)
app.run([])
