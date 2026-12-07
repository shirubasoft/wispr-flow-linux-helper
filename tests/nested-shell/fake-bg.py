# A maximized ordinary window under the pill, like a real desktop.
import gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk
app = Gtk.Application(application_id='test.background')
def on_activate(a):
    w = Gtk.ApplicationWindow(application=a, title='background')
    m = Gtk.EventControllerMotion()
    m.connect('enter', lambda c, x, y: print(f'BG enter {x:.0f},{y:.0f}', flush=True))
    w.add_controller(m)
    w.maximize(); w.present()
app.connect('activate', on_activate)
app.run(None)
