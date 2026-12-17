#!/usr/bin/python3 -I
"""A stand-in for the GNOME ScreenCast portal on a private session bus, for the tests only.

  python3 -I fake-portal.py <scenario> <log file> [<PipeWire node id>]

It owns org.freedesktop.portal.Desktop and, unless the scenario says otherwise, GNOME Shell, Mutter's
ScreenCast and IdleMonitor, with the properties and methods the helper reads. Each portal call and each idle
watch is written to the log file as one JSON line. OpenPipeWireRemote
hands over a socket to $XDG_RUNTIME_DIR/pipewire-0, a private PipeWire, when one runs there.
It prints "ready" once every name is owned.

Scenarios: window, static (the window that rarely changes), monitor, missing-type, two-windows, cancel,
hold (the dialog stays open), gnome-stop (GNOME closes the session), portal-crash (the portal leaves, GNOME Shell stays), shell-quits (GNOME Shell
leaves, the portal stays), lock, idle, no-window, no-shell, mute-shell (the name is owned, nothing answers),
no-idle, old.
"""
import json
import os
import socket
import sys

import gi
gi.require_version('Gio', '2.0')
gi.require_version('GLib', '2.0')
from gi.repository import Gio, GLib

SCENARIO, LOG = sys.argv[1], sys.argv[2]
NODE = int(sys.argv[3]) if len(sys.argv) > 3 else 42
PATH = '/org/freedesktop/portal/desktop'

XML = '''<node>
<interface name="org.freedesktop.portal.ScreenCast">
  <method name="CreateSession"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="SelectSources"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="Start"><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="OpenPipeWireRemote"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="h" direction="out"/></method>
  <property name="AvailableSourceTypes" type="u" access="read"/>
  <property name="AvailableCursorModes" type="u" access="read"/>
  <property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.portal.Request"><method name="Close"/></interface>
<interface name="org.freedesktop.portal.Session"><method name="Close"/></interface>
<interface name="org.gnome.Shell"><property name="ShellVersion" type="s" access="read"/></interface>
<interface name="org.gnome.Mutter.ScreenCast"><property name="Version" type="i" access="read"/></interface>
<interface name="org.gnome.Mutter.IdleMonitor">
  <method name="GetIdletime"><arg type="t" direction="out"/></method>
  <method name="AddIdleWatch"><arg type="t" direction="in"/><arg type="u" direction="out"/></method>
  <method name="RemoveWatch"><arg type="u" direction="in"/></method>
  <signal name="WatchFired"><arg type="u"/></signal>
</interface>
</node>'''
INFO = Gio.DBusNodeInfo.new_for_xml(XML)
SCREENCAST, REQUEST, SESSION, SHELL, MUTTER_SCREENCAST, IDLE_MONITOR = INFO.interfaces
IDLE_PATH = '/org/gnome/Mutter/IdleMonitor/Core'

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
loop = GLib.MainLoop()
objects = []
watches = []


def log(**entry):
    with open(LOG, 'a', encoding='utf-8') as out:
        out.write(json.dumps(entry) + '\n')


def export(path, interface, on_close):
    def call(_conn, _sender, _path, _iface, method, _params, invocation):
        log(call=f'{interface.name.rsplit(".", 1)[1]}.{method}', path=path)
        on_close()
        invocation.return_value(None)
    objects.append(bus.register_object(path, interface, call, None, None))


def request(sender, options, answer):
    """Answers a portal call through a Request object, as the real portal does, after a short delay."""
    path = f'{PATH}/request/{sender[1:].replace(".", "_")}/{options["handle_token"]}'
    state = {'closed': False}
    export(path, REQUEST, lambda: state.update(closed=True))

    def respond():
        if not state['closed'] and answer is not None:
            code, results = answer()
            bus.emit_signal(sender, path, 'org.freedesktop.portal.Request', 'Response', GLib.Variant('(ua{sv})', (code, results)))
        return False
    GLib.timeout_add(50, respond)
    return path


def streams():
    types = {'window': [2], 'monitor': [1], 'two-windows': [2, 2], 'missing-type': [None]}.get(SCENARIO, [2])
    out = []
    for index, source in enumerate(types):
        props = {'size': GLib.Variant('(ii)', (640, 360))}
        if source is not None:
            props['source_type'] = GLib.Variant('u', source)
        out.append((NODE + index, props))
    return 0, {'streams': GLib.Variant('a(ua{sv})', out)}


def later(ms, action):
    GLib.timeout_add(ms, lambda: action() or False)


def pipewire_socket():
    runtime = os.environ.get('XDG_RUNTIME_DIR', '')
    remote = socket.socket(socket.AF_UNIX)
    if os.path.exists(f'{runtime}/pipewire-0'):
        remote.connect(f'{runtime}/pipewire-0')
    return remote


def after_start(sender, session):
    if SCENARIO == 'gnome-stop':
        later(1500, lambda: bus.emit_signal(sender, session, 'org.freedesktop.portal.Session', 'Closed', GLib.Variant('(a{sv})', ({},))))
    elif SCENARIO == 'portal-crash':
        later(1500, lambda: release('org.freedesktop.portal.Desktop'))
    elif SCENARIO == 'shell-quits':
        later(1500, lambda: release('org.gnome.Shell'))
    elif SCENARIO == 'lock':
        later(1500, lambda: bus.emit_signal(None, '/org/gnome/ScreenSaver', 'org.gnome.ScreenSaver', 'ActiveChanged', GLib.Variant('(b)', (True,))))
    elif SCENARIO == 'idle':
        later(1500, lambda: [bus.emit_signal(None, IDLE_PATH, IDLE_MONITOR.name, 'WatchFired', GLib.Variant('(u)', (w,))) for w in watches])


def release(name):
    bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ReleaseName', GLib.Variant('(s)', (name,)),
                  GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, None)


def on_idle_call(_conn, _sender, _path, _iface, method, params, invocation):
    if method == 'GetIdletime':
        invocation.return_value(GLib.Variant('(t)', (1200,)))
    elif method == 'AddIdleWatch':
        watches.append(len(watches) + 7)
        log(call='AddIdleWatch', options={'interval': params.unpack()[0]})
        invocation.return_value(GLib.Variant('(u)', (watches[-1],)))
    else:
        invocation.return_value(None)


def on_call(_conn, sender, _path, _iface, method, params, invocation):
    args = params.unpack()
    options = args[-1]
    log(call=method, options=options, args=[a for a in args[:-1]])
    if method == 'CreateSession':
        session = f'{PATH}/session/{sender[1:].replace(".", "_")}/{options["session_handle_token"]}'
        export(session, SESSION, lambda: None)
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, lambda: (0, {'session_handle': GLib.Variant('s', session)})),)))
    elif method == 'SelectSources':
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, lambda: (0, {})),)))
    elif method == 'Start':
        answer = {'cancel': lambda: (1, {}), 'hold': None}.get(SCENARIO, streams)
        if answer is streams:
            after_start(sender, args[0])
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, answer),)))
    elif method == 'OpenPipeWireRemote':
        # The list keeps its own copy: like the real portal, this side closes the socket.
        remote = pipewire_socket()
        fds = Gio.UnixFDList()
        index = fds.append(remote.fileno())
        remote.close()
        invocation.return_value_with_unix_fd_list(GLib.Variant('(h)', (index,)), fds)


def on_get(_conn, _sender, _path, _iface, name):
    values = {'AvailableSourceTypes': 1 if SCENARIO == 'no-window' else 3, 'AvailableCursorModes': 7, 'version': 3 if SCENARIO == 'old' else 5}
    return GLib.Variant('u', values[name])


bus.register_object(PATH, SCREENCAST, on_call, on_get, None)
if SCENARIO != 'mute-shell':
    bus.register_object('/org/gnome/Shell', SHELL, None, lambda *_: GLib.Variant('s', '50.0'), None)
bus.register_object('/org/gnome/Mutter/ScreenCast', MUTTER_SCREENCAST, None, lambda *_: GLib.Variant('i', 4), None)
if SCENARIO != 'no-idle':
    bus.register_object(IDLE_PATH, IDLE_MONITOR, on_idle_call, None, None)
names = ['org.freedesktop.portal.Desktop', 'org.gnome.ScreenSaver']
if SCENARIO != 'no-shell':
    names += ['org.gnome.Shell', 'org.gnome.Mutter.ScreenCast']
if SCENARIO != 'no-idle':
    names.append('org.gnome.Mutter.IdleMonitor')
for name in names:
    reply = bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName', GLib.Variant('(su)', (name, 4)),
                          GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, None)
    if reply.unpack()[0] != 1:
        sys.exit(f'name {name} unavailable')
print('ready', flush=True)
loop.run()
