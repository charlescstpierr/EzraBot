#!/usr/bin/python3 -I
"""A stand-in for GNOME's RemoteDesktop, ScreenCast and GlobalShortcuts portals on a private bus, for the tests only.

  python3 -I fake-pilot-portal.py <scenario> <log file>

It owns org.freedesktop.portal.Desktop, GNOME Shell and Mutter's ScreenCast names, and a fake screen on the private
PipeWire of $XDG_RUNTIME_DIR. Like Mutter, the screen sends a full image when its content changes and a buffer with only
the pointer metadata when the pointer moves, at most 30 times per second within each uninterrupted stream, each dated by the monotonic clock. A stream that
starts again sends a full image, and while it is paused nothing is sent, the pointer included. The pointer goes where the Notify calls send it,
and each click or key changes the colour of the screen, so the next image shows that a gesture arrived. Every portal call
is one JSON line in the log, with `t` from the monotonic clock. Keys and buttons still pressed are logged on each change.

Its standard input takes test actions, one per line: `human X Y` (a person moves the pointer), `leave` (a person moves
the pointer to another monitor: the metadata says id 0 until the next move), `shortcut` (the stop shortcut), `confirm
[T]` (the confirm shortcut, which GNOME says was pressed at T: now by default, in milliseconds of the monotonic clock
cut to 32 bits; again while the keys stay down), `confirm-release` (its keys are up), `gnome-stop` (GNOME's own stop),
`gnome-stop-on-call` (GNOME's own stop while the next input call runs: Closed leaves first, then that call fails),
`lock`, `scene X,Y,WIDTH,HEIGHT,RRGGBB…` (what the screen shows from now on, rectangles from back to front; clicks no
longer change its colour), `price TEXT` (a window with a button « Payer TEXT $ » in small letters at its centre), `freeze MS`
(Mutter answers and draws nothing for this long), `lag MS` (only the video is late: no buffer is free for this long),
`hold-until-restart [human X Y | shortcut | blink MS]` (hold video until the stream restarts, then move or trigger the shortcut if asked;
`blink`: MS after the first image, restore the previous scene. Switch back after another MS. Log each change when its frame is sent),
`screen-node` (log the screen's node after any frame being sent),
`restart-lag MS` (a delay at the next restart). A restart during `lag MS` is logged as `restart-held`. Other actions include `late MS`
(only the video is late: the next image is made now and arrives after this long), `old MS` (each image from now on says it was
made this long ago), `corrupted header|chunk|empty` (each image from now on says there that its pixels are corrupted, or that it has none), `portal-crash` (the portal leaves the
bus), `respond` (answers a held Start, whose dialog is logged as `dialog` once it can be closed). It prints "ready" once every name is owned. Like the real portal, it closes the
sessions of a client that leaves the bus.

Scenarios: accept, cadence (continuous pointer updates with the capture times logged), slow (each input call answers after 10 ms, so a stop lands in the middle of a gesture), scaled (logical
size half the image), refuse, cancel, hold, no-control, window-source, two-monitors, no-shortcuts, shortcut-refused,
stop-shortcut-only (GNOME accepts the stop shortcut and refuses the confirm one),
no-metadata, no-shell, press-fails (the first key or button press reaches the screen, then its call answers an error, as
a call that timed out).
"""
import ctypes
import importlib.util
import json
import os
import socket
import struct
import sys
import threading
import time

import gi
gi.require_version('Gio', '2.0')
gi.require_version('GLib', '2.0')
from gi.repository import Gio, GLib
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.realpath(__file__))
# No __pycache__ in the source tree.
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('pilot', os.path.join(HERE, '..', 'helper', 'desktop-pilot.py'))
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)

SCENARIO, LOG = sys.argv[1], sys.argv[2]
PATH = '/org/freedesktop/portal/desktop'
WIDTH, HEIGHT = 800, 450
LOGICAL = (WIDTH // 2, HEIGHT // 2) if SCENARIO == 'scaled' else (WIDTH, HEIGHT)

XML = '''<node>
<interface name="org.freedesktop.portal.RemoteDesktop">
  <method name="CreateSession"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="SelectDevices"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="Start"><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="NotifyPointerMotionAbsolute"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="in"/><arg type="d" direction="in"/><arg type="d" direction="in"/></method>
  <method name="NotifyPointerButton"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="in"/></method>
  <method name="NotifyPointerAxisDiscrete"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="in"/><arg type="i" direction="in"/></method>
  <method name="NotifyKeyboardKeysym"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="in"/></method>
  <property name="AvailableDeviceTypes" type="u" access="read"/>
  <property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.portal.ScreenCast">
  <method name="SelectSources"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="OpenPipeWireRemote"><arg type="o" direction="in"/><arg type="a{sv}" direction="in"/><arg type="h" direction="out"/></method>
  <property name="AvailableSourceTypes" type="u" access="read"/>
  <property name="AvailableCursorModes" type="u" access="read"/>
  <property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.portal.GlobalShortcuts">
  <method name="CreateSession"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <method name="BindShortcuts"><arg type="o" direction="in"/><arg type="a(sa{sv})" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
  <property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.host.portal.Registry">
  <method name="Register"><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/></method>
</interface>
<interface name="org.freedesktop.portal.Request"><method name="Close"/></interface>
<interface name="org.freedesktop.portal.Session"><method name="Close"/></interface>
<interface name="org.gnome.Shell"><property name="ShellVersion" type="s" access="read"/></interface>
<interface name="org.gnome.Mutter.ScreenCast"><property name="Version" type="i" access="read"/></interface>
</node>'''
INFO = Gio.DBusNodeInfo.new_for_xml(XML)
REMOTE, SCREENCAST, SHORTCUTS, REGISTRY, REQUEST, SESSION, SHELL, MUTTER_SCREENCAST = INFO.interfaces

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
loop = GLib.MainLoop()
state = {'sender': None, 'session': None, 'shortcuts': None, 'held': None, 'closed': set(), 'failed': False, 'stop_on_call': False}
pressed = set()


def log(**entry):
    with open(LOG, 'a', encoding='utf-8') as out:
        out.write(json.dumps({'t': time.monotonic(), **entry}) + '\n')


class Screen(pilot.VideoStream):
    """The fake monitor: a solid colour, and the pointer as metadata."""

    def __init__(self):
        self.cursor = (WIDTH // 2, HEIGHT // 2)
        self.gestures = 0
        self.scene = None
        self.scene_before = None
        self.blink_ms = 0
        self.blink_frame = False
        self.enabled = False
        self.on_restart = None
        self.restart_lag = 0.0
        self.lag_until = 0.0
        self.late = 0.0
        self.old_ns = 0
        self.corrupted = None
        self.content_dirty = True
        self.cursor_dirty = True
        self.lock = threading.Lock()
        self.frame_pending = False
        self.discard_pending_frame = False
        self.next_frame = 0.0
        super().__init__('ezrabot-faux-ecran', None, pilot.ANY_NODE, pilot.FLAG_DRIVER | pilot.FLAG_MAP_BUFFERS, pilot.DIRECTION_OUTPUT,
                         pilot.video_format((WIDTH, HEIGHT)))
        self.clock()

    def properties(self):
        return {'media.class': 'Video/Source', 'node.name': 'ezrabot-faux-ecran', 'media.type': 'Video', 'media.category': 'Source',
                'media.role': 'Screen'}

    def buffer_params(self, width, height):
        meta_types = [pilot.META_HEADER] + ([] if SCENARIO == 'no-metadata' else [pilot.META_CURSOR])
        return [pilot.pod_object(pilot.OBJ_BUFFERS, pilot.PARAM_BUFFERS, [
            (pilot.BUFFERS_BUFFERS, pilot.pod_choice(pilot.CHOICE_RANGE, pilot.POD_INT, '<i', [(4,), (2,), (8,)])),
            (pilot.BUFFERS_BLOCKS, pilot.pod_int(1)), (pilot.BUFFERS_SIZE, pilot.pod_int(width * height * 4)),
            (pilot.BUFFERS_STRIDE, pilot.pod_int(width * 4)),
            (pilot.BUFFERS_DATATYPE, pilot.pod_choice(pilot.CHOICE_FLAGS, pilot.POD_INT, '<i', [(1 << pilot.DATA_MEMFD,)])),
        ])] + [pilot.pod_object(pilot.OBJ_META, pilot.PARAM_META, [
            (pilot.META_TYPE, pilot.pod_id(kind)),
            (pilot.META_SIZE, pilot.pod_int(32 if kind == pilot.META_HEADER else pilot.cursor_meta_size(64, 64))),
        ]) for kind in meta_types]

    def state_changed(self, state):
        """As Mutter does (meta_screen_cast_stream_src_enable): a stream that starts redraws the whole screen."""
        with self.lock:
            self.enabled = state == pilot.STREAM_STREAMING
            on_restart = None
            if self.enabled:
                on_restart, self.on_restart = self.on_restart, None
                if on_restart and on_restart[0] == 'blink':
                    self.blink_ms = int(on_restart[1])
                if time.monotonic() < self.lag_until:
                    log(call='restart-held')
            if self.enabled and self.restart_lag:
                self.lag_until = time.monotonic() + self.restart_lag
                self.restart_lag = 0.0
            self.content_dirty = self.content_dirty or self.enabled
        if on_restart == ['shortcut']:
            GLib.idle_add(emit_shortcut, on_restart)
        elif on_restart and on_restart[0] == 'human':
            self.move(int(on_restart[1]), int(on_restart[2]))
        if self.enabled:
            self.request_frame()
        elif self.frame_pending:
            self.frame_pending = False
            self.discard_pending_frame = True
            self.next_frame = time.monotonic() + 1 / pilot.MAX_FPS
        elif not self.discard_pending_frame:
            self.next_frame = 0.0

    def move(self, x, y):
        return self.place((int(round(x)), int(round(y))))

    def place(self, cursor):
        """None: the pointer is on another monitor."""
        with self.lock:
            moved_at = time.monotonic()
            self.cursor = cursor
            self.cursor_dirty = True
            return moved_at

    def changed(self):
        with self.lock:
            self.gestures += 1
            self.content_dirty = True

    def show(self, rectangles):
        scene = Image.new('RGB', (WIDTH, HEIGHT))
        for x, y, width, height, colour in rectangles:
            scene.paste(f'#{colour}', (int(x), int(y), int(x) + int(width), int(y) + int(height)))
        self.draw(scene)

    def price(self, text):
        scene = Image.new('RGB', (WIDTH, HEIGHT), '#fafafa')
        pen = ImageDraw.Draw(scene)
        pen.rectangle((300, 180, 500, 220), fill='#3584e4')
        pen.text((WIDTH // 2, 200), f'Payer {text} $', '#ffffff', ImageFont.load_default(11), 'mm')
        self.draw(scene)

    def draw(self, scene):
        with self.lock:
            self.scene_before, self.scene = self.scene, scene.tobytes('raw', 'BGRX')
            self.content_dirty = True

    def blink(self, next_ms):
        with self.lock:
            self.scene_before, self.scene = self.scene, self.scene_before
            self.content_dirty = True
            self.blink_frame = True
            self.blink_ms = next_ms
        return False

    def clock(self):
        if self.enabled and not self.frame_pending:
            self.locked(self.request_frame)
        remaining = self.next_frame - time.monotonic()
        delay = remaining if remaining > 0 else 1 / pilot.MAX_FPS
        GLib.timeout_add(int(1000 * delay) + 1, self.clock)
        return False

    def request_frame(self):
        with self.lock:
            if not self.enabled or self.frame_pending or self.on_restart is not None:
                return
            if time.monotonic() < max(self.next_frame, self.lag_until):
                return
            if not (self.content_dirty or self.cursor_dirty):
                return
            self.discard_pending_frame = False
            self.frame_pending = True
        if pilot.PW.pw_stream_trigger_process(self.stream) < 0:
            self.frame_pending = False

    def process(self):
        if self.discard_pending_frame:
            self.discard_pending_frame = False
            self.next_frame = 0.0
            GLib.idle_add(self.locked, self.request_frame)
            return
        if not self.frame_pending:
            return
        buffer = pilot.PW.pw_stream_dequeue_buffer(self.stream)
        if not buffer:
            self.frame_pending = False
            return
        spa = buffer.contents.buffer.contents
        data = spa.datas[0]
        chunk = data.chunk.contents
        with self.lock:
            full, cursor, gestures, scene = self.content_dirty, self.cursor, self.gestures, self.scene
            self.content_dirty = self.cursor_dirty = False
            blink, self.blink_frame = self.blink_frame, False
            delay, self.blink_ms = self.blink_ms, 0
            late, self.late = self.late, 0.0
            captured_ns = time.monotonic_ns()
            self.next_frame = captured_ns / 1e9 + 1 / pilot.MAX_FPS
            if SCENARIO == 'cadence':
                self.cursor_dirty = True
                log(call='frame', t=captured_ns / 1e9)
        header = pilot.find_meta(spa, pilot.META_HEADER, ctypes.sizeof(pilot.Header))
        if header:
            pilot.Header.from_address(header).pts = captured_ns - self.old_ns
            pilot.Header.from_address(header).flags = pilot.HEADER_CORRUPTED if self.corrupted == 'header' else 0
        chunk.flags = {'chunk': pilot.CHUNK_CORRUPTED, 'empty': pilot.CHUNK_EMPTY}.get(self.corrupted, 0)
        has_pixels = full and data.data and data.maxsize >= WIDTH * HEIGHT * 4
        if has_pixels:
            colour = struct.pack('<I', 0xff2e7d32 if gestures % 2 == 0 else 0xff1565c0)
            ctypes.memmove(data.data, scene or colour * (WIDTH * HEIGHT), WIDTH * HEIGHT * 4)
            chunk.offset, chunk.size, chunk.stride = 0, WIDTH * HEIGHT * 4, WIDTH * 4
        else:
            chunk.offset, chunk.size, chunk.stride = 0, 0, WIDTH * 4
        meta = pilot.find_meta(spa, pilot.META_CURSOR, ctypes.sizeof(pilot.Cursor))
        if meta:
            target = pilot.Cursor.from_address(meta)
            # Like Mutter, id 0 when the pointer is not on this monitor.
            target.id, target.flags, target.x, target.y, target.hotspot_x, target.hotspot_y, target.bitmap_offset = (
                (0, 0, 0, 0, 0, 0, 0) if cursor is None else (1, 0, *cursor, 0, 0, 0))
        time.sleep(late)
        offered = time.monotonic()
        queued = pilot.PW.pw_stream_queue_buffer(self.stream, buffer)
        self.frame_pending = False
        if queued >= 0 and has_pixels and not self.corrupted:
            if blink:
                log(call='blink', t=offered)
            if delay:
                GLib.timeout_add(delay, self.blink, 0 if blink else delay)

    def node(self):
        return self.locked(lambda: pilot.PW.pw_stream_get_node_id(self.stream))


pilot.bind_pipewire()
screen = Screen()


def export(path, interface, on_close):
    def call(_conn, _sender, _path, _iface, method, _params, invocation):
        log(call=f'{interface.name.rsplit(".", 1)[1]}.{method}', path=path)
        on_close()
        invocation.return_value(None)
    bus.register_object(path, interface, call, None, None)


def request(sender, options, answer):
    """Answers through a Request object, as the real portal does, after a short delay. None holds the answer."""
    path = f'{PATH}/request/{sender[1:].replace(".", "_")}/{options["handle_token"]}'
    closed = {'value': False}
    export(path, REQUEST, lambda: closed.update(value=True))

    def respond():
        if not closed['value']:
            code, results = answer()
            bus.emit_signal(sender, path, 'org.freedesktop.portal.Request', 'Response', GLib.Variant('(ua{sv})', (code, results)))
        return False
    if answer is None:
        state['held'] = respond
        log(call='dialog', path=path)
    else:
        GLib.timeout_add(30, respond)
    return path


def started():
    if SCENARIO == 'refuse':
        return 2, {}
    if SCENARIO == 'cancel':
        return 1, {}
    source = 2 if SCENARIO == 'window-source' else 1
    streams = [(screen.node() + index, {'size': GLib.Variant('(ii)', LOGICAL), 'source_type': GLib.Variant('u', source)})
               for index in range(2 if SCENARIO == 'two-monitors' else 1)]
    return 0, {'devices': GLib.Variant('u', 0 if SCENARIO == 'no-control' else 3), 'streams': GLib.Variant('a(ua{sv})', streams)}


def session_path(sender, options):
    path = f'{PATH}/session/{sender[1:].replace(".", "_")}/{options["session_handle_token"]}'
    export(path, SESSION, lambda: state['closed'].add(path))
    return path


def on_call(_conn, sender, _path, iface, method, params, invocation):
    args = params.unpack()
    name = f'{iface.rsplit(".", 1)[1]}.{method}'
    if method.startswith('Notify'):
        session, _options, *values = args
        if state['stop_on_call'] and session == state['session']:
            state['stop_on_call'] = False
            state['closed'].add(session)
            bus.emit_signal(state['sender'], session, 'org.freedesktop.portal.Session', 'Closed', GLib.Variant('(a{sv})', ({},)))
        log(call=name, session=session, args=values, live=session == state['session'] and session not in state['closed'])
        if session != state['session'] or session in state['closed']:
            invocation.return_dbus_error('org.freedesktop.portal.Error.NotAllowed', 'session closed')
            return
        if method == 'NotifyPointerMotionAbsolute':
            screen.move(values[1], values[2])
        elif method in ('NotifyPointerButton', 'NotifyKeyboardKeysym'):
            held = (method, values[0])
            if values[1]:
                pressed.add(held)
                screen.changed()
            else:
                pressed.discard(held)
            log(call='pressed', held=sorted(f'{kind}:{code}' for kind, code in pressed))
            if SCENARIO == 'press-fails' and values[1] and not state['failed']:
                state['failed'] = True
                invocation.return_dbus_error('org.freedesktop.DBus.Error.NoReply', 'no reply')
                return
        if SCENARIO == 'slow':
            GLib.timeout_add(10, lambda: invocation.return_value(None) or False)
        else:
            invocation.return_value(None)
        return
    options = args[-1] if args and isinstance(args[-1], dict) else {}
    log(call=name, options={key: value for key, value in options.items() if key != 'handle_token'}, args=[a for a in args[:-1] if not isinstance(a, list)])
    if state['sender'] is None:
        Gio.bus_watch_name_on_connection(bus, sender, Gio.BusNameWatcherFlags.NONE, None, client_gone)
    state['sender'] = sender
    if name == 'Registry.Register':
        invocation.return_value(None)
    elif name == 'GlobalShortcuts.CreateSession':
        path = session_path(sender, options)
        state['shortcuts'] = path
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, lambda: (0, {'session_handle': GLib.Variant('s', path)})),)))
    elif name == 'GlobalShortcuts.BindShortcuts':
        bound = [(shortcut, {'trigger_description': GLib.Variant('s', 'Ctrl+Alt+B')}) for shortcut, _ in args[1] if SCENARIO != 'stop-shortcut-only' or shortcut == 'stop']
        log(call='bound', args=[shortcut for shortcut, _ in bound])
        answer = (lambda: (1, {})) if SCENARIO == 'shortcut-refused' else (lambda: (0, {'shortcuts': GLib.Variant('a(sa{sv})', bound)}))
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, answer),)))
    elif name == 'RemoteDesktop.CreateSession':
        path = session_path(sender, options)
        state['session'] = path
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, lambda: (0, {'session_handle': GLib.Variant('s', path)})),)))
    elif name in ('RemoteDesktop.SelectDevices', 'ScreenCast.SelectSources'):
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, lambda: (0, {})),)))
    elif name == 'RemoteDesktop.Start':
        invocation.return_value(GLib.Variant('(o)', (request(sender, options, None if SCENARIO == 'hold' else started),)))
    elif name == 'ScreenCast.OpenPipeWireRemote':
        remote = socket.socket(socket.AF_UNIX)
        remote.connect(f'{os.environ["XDG_RUNTIME_DIR"]}/pipewire-0')
        fds = Gio.UnixFDList()
        index = fds.append(remote.fileno())
        remote.close()
        invocation.return_value_with_unix_fd_list(GLib.Variant('(h)', (index,)), fds)
    else:
        invocation.return_dbus_error('org.freedesktop.DBus.Error.UnknownMethod', name)


def client_gone(_conn, _name):
    """The client left the bus: the real portal closes its sessions, and Mutter drops the virtual devices."""
    open_sessions = [path for path in (state['session'], state['shortcuts']) if path and path not in state['closed']]
    state['closed'].update(open_sessions)
    log(call='client-gone', closed=open_sessions)


def on_get(_conn, _sender, _path, iface, prop):
    if iface == 'org.freedesktop.portal.GlobalShortcuts' and SCENARIO == 'no-shortcuts':
        return None
    values = {
        ('org.freedesktop.portal.RemoteDesktop', 'AvailableDeviceTypes'): 7, ('org.freedesktop.portal.RemoteDesktop', 'version'): 2,
        ('org.freedesktop.portal.ScreenCast', 'AvailableSourceTypes'): 7,
        ('org.freedesktop.portal.ScreenCast', 'AvailableCursorModes'): 3 if SCENARIO == 'no-metadata' else 7,
        ('org.freedesktop.portal.ScreenCast', 'version'): 5, ('org.freedesktop.portal.GlobalShortcuts', 'version'): 1,
    }
    return GLib.Variant('u', values[(iface, prop)])


def release(name):
    bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ReleaseName', GLib.Variant('(s)', (name,)),
                  GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, None)


# No read ahead: a second line that came with the first one would wait in a buffer the main loop does not see.
actions = open(0, 'rb', buffering=0)


def emit_shortcut(words):
    if state['shortcuts']:
        at = int(words[1]) if len(words) > 1 else int(time.monotonic() * 1000) % 2**32
        bus.emit_signal(state['sender'], PATH, 'org.freedesktop.portal.GlobalShortcuts', 'Deactivated' if words[0] == 'confirm-release' else 'Activated',
                        GLib.Variant('(osta{sv})', (state['shortcuts'], 'stop' if words[0] == 'shortcut' else 'confirm', at, {})))
    return False


def action(_fd, _condition):
    line = actions.readline().decode()
    if not line:
        loop.quit()
        return False
    words = line.split()
    started = time.monotonic()
    if words[:1] == ['scene']:
        screen.show(rectangle.split(',') for rectangle in words[1:])
    elif words[:1] == ['price']:
        screen.price(words[1])
    elif words[:1] == ['human'] and len(words) == 3:
        started = screen.move(int(words[1]), int(words[2]))
    elif words == ['leave']:
        started = screen.place(None)
    elif words[:1] in (['shortcut'], ['confirm'], ['confirm-release']):
        emit_shortcut(words)
    elif words == ['gnome-stop'] and state['session']:
        state['closed'].add(state['session'])
        bus.emit_signal(state['sender'], state['session'], 'org.freedesktop.portal.Session', 'Closed', GLib.Variant('(a{sv})', ({},)))
    elif words == ['gnome-stop-on-call']:
        state['stop_on_call'] = True
    elif words[:1] == ['hold-until-restart']:
        with screen.lock:
            screen.on_restart = words[1:]
    elif words[:1] == ['lag']:
        with screen.lock:
            screen.lag_until = time.monotonic() + int(words[1]) / 1000
    elif words[:1] == ['restart-lag']:
        with screen.lock:
            screen.restart_lag = int(words[1]) / 1000
    elif words[:1] == ['late']:
        with screen.lock:
            screen.late, screen.content_dirty = int(words[1]) / 1000, True
    elif words[:1] == ['old']:
        screen.old_ns = int(words[1]) * 10**6
    elif words[:1] == ['corrupted']:
        screen.corrupted = words[1]
    elif words[:1] == ['freeze']:
        # Mutter answers and draws on one thread: the screen shows what it showed, then the scene drawn meanwhile.
        with screen.lock:
            log(action=words, t=started)
            time.sleep(int(words[1]) / 1000)
        return True
    elif words == ['screen-node']:
        log(action=words, args=[screen.node()])
        return True
    elif words == ['lock']:
        bus.emit_signal(None, '/org/gnome/ScreenSaver', 'org.gnome.ScreenSaver', 'ActiveChanged', GLib.Variant('(b)', (True,)))
    elif words == ['portal-crash']:
        release('org.freedesktop.portal.Desktop')
    elif words == ['respond'] and state['held']:
        state['held']()
    log(action=words, t=started)
    return True


for interface in (REMOTE, SCREENCAST, SHORTCUTS, REGISTRY):
    bus.register_object(PATH, interface, on_call, on_get, None)
if SCENARIO != 'no-shell':
    bus.register_object('/org/gnome/Shell', SHELL, None, lambda *_: GLib.Variant('s', '50.1'), None)
bus.register_object('/org/gnome/Mutter/ScreenCast', MUTTER_SCREENCAST, None, lambda *_: GLib.Variant('i', 4), None)
names = ['org.freedesktop.portal.Desktop', 'org.gnome.ScreenSaver'] + ([] if SCENARIO == 'no-shell' else ['org.gnome.Shell', 'org.gnome.Mutter.ScreenCast'])
for name in names:
    reply = bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName', GLib.Variant('(su)', (name, 4)),
                          GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, None)
    if reply.unpack()[0] != 1:
        sys.exit(f'name {name} unavailable')
for _ in range(100):
    if screen.node() != pilot.ANY_NODE:
        break
    time.sleep(0.05)
GLib.io_add_watch(actions.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, action)
print('ready', flush=True)
loop.run()
screen.close()
