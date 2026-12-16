#!/usr/bin/python3 -I
"""Shares one GNOME window, read only, with the EzraBot preview window.

The Electron main process starts this helper and reads its standard output, a stream of messages
framed as a 4-byte big-endian length, a kind byte, then the payload:

  J  a JSON event: {"event": "selecting"}, {"event": "started"}, {"event": "ended", "reason": ...}
  F  one JPEG image of the shared window

The helper asks the ScreenCast portal for a single window (types=WINDOW, multiple=false,
persist_mode=0: no restore token is ever asked for or kept), checks that the portal really returned
one window, then reads its PipeWire stream locally. It has no other output: no file, no network.
It ends the portal session and exits when its standard input closes, on SIGTERM, when GNOME closes the
session, when GNOME Shell leaves, when the screen locks, after five idle minutes, or on any doubt. The
last event is always "ended".

Only GLib, Gio and Gst typelibs are needed: the appsink is driven by its action signal, so GstApp
and GstVideo stay optional. Pillow encodes each image: GNOME sends the window with a transparent
margin for its shadow, which the helper trims before the JPEG.
"""
import io
import json
import os
import signal
import struct
import sys
import threading

EVENT = ord('J')
FRAME = ord('F')
OUT = sys.stdout.buffer

DESKTOP = 'org.freedesktop.portal.Desktop'
DESKTOP_PATH = '/org/freedesktop/portal/desktop'
SCREENCAST = 'org.freedesktop.portal.ScreenCast'
REQUEST = 'org.freedesktop.portal.Request'
SESSION = 'org.freedesktop.portal.Session'
SOURCE_WINDOW = 2
# GNOME Shell shows its own screen sharing indicator, with a stop, for every Mutter screen cast
# (js/ui/status/remoteAccess.js). No D-Bus API says the indicator is visible: both must answer, and stay.
SHELL = 'org.gnome.Shell'
MUTTER_SCREENCAST = 'org.gnome.Mutter.ScreenCast'
IDLE_MONITOR = 'org.gnome.Mutter.IdleMonitor'
IDLE_PATH = '/org/gnome/Mutter/IdleMonitor/Core'
IDLE_LIMIT_MS = 5 * 60 * 1000
MAX_FPS = 4
JPEG_QUALITY = 80
# The JPEG has no alpha: a partly transparent pixel, such as the window's shadow, is drawn over the preview's
# background, light or dark (--dark), and a fully transparent one becomes that grey whatever colour it hides.
MATTE = (14, 14, 17) if sys.argv[1:] == ['--dark'] else (243, 243, 246)
CALL_TIMEOUT_MS = 5000
FRAME_QUEUE = 'queue leaky=downstream max-size-buffers=1 max-size-time=0 max-size-bytes=0'
ELEMENTS = ('pipewiresrc', 'queue', 'videoconvert', 'appsink')


def send(kind, payload):
    OUT.write(struct.pack('>IB', len(payload), kind) + payload)
    OUT.flush()


def event(name, **fields):
    send(EVENT, json.dumps({'event': name, **fields}).encode())


try:
    import gi
    gi.require_version('GLib', '2.0')
    gi.require_version('Gio', '2.0')
    gi.require_version('Gst', '1.0')
    from gi.repository import Gio, GLib, Gst
    from PIL import Image
except (ImportError, ValueError):
    event('ended', reason='missing-dependency')
    sys.exit(0)


def encode(data, width, height):
    """One RGBA image as a JPEG cut to its visible part, or None when nothing is visible.

    Only the fully transparent margin is cut: opaque black stays, and so does a black border."""
    if width <= 0 or height <= 0 or len(data) != width * height * 4:
        raise ValueError('not a packed RGBA image')
    image = Image.frombuffer('RGBA', (width, height), data, 'raw', 'RGBA', 0, 1)
    alpha = image.getchannel('A')
    box = alpha.getbbox()
    if box is None:
        return None
    flat = Image.new('RGB', (box[2] - box[0], box[3] - box[1]), MATTE)
    flat.paste(image.crop(box), mask=alpha.crop(box))
    out = io.BytesIO()
    flat.save(out, 'JPEG', quality=JPEG_QUALITY)
    return out.getvalue()


def unavailable():
    """The reason sharing cannot start here, or None."""
    Gst.init(None)
    if any(Gst.ElementFactory.find(name) is None for name in ELEMENTS):
        return 'missing-dependency'
    desktops = os.environ.get('XDG_CURRENT_DESKTOP', '').split(':')
    if os.environ.get('XDG_SESSION_TYPE') != 'wayland' or 'GNOME' not in desktops:
        return 'not-gnome-wayland'
    return None


class Share:
    def __init__(self, bus, loop):
        self.bus = bus
        self.loop = loop
        self.sender = bus.get_unique_name()[1:].replace('.', '_')
        self.tokens = 0
        self.request = None
        self.session = None
        self.pipeline = None
        self.ended = False
        self.resume_stream = threading.Event()
        self.idle_watch = None

    def token(self):
        self.tokens += 1
        return f'ezrabot{os.getpid()}_{self.tokens}'

    def get(self, bus_name, path, interface, prop):
        reply = self.bus.call_sync(bus_name, path, 'org.freedesktop.DBus.Properties', 'Get', GLib.Variant('(ss)', (interface, prop)),
                                   GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None)
        return reply.unpack()[0]

    def idle_call(self, method, args, reply):
        return self.bus.call_sync(IDLE_MONITOR, IDLE_PATH, IDLE_MONITOR, method, args, GLib.VariantType(reply),
                                  Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None).unpack()[0]

    def refusal(self):
        """Before any dialog: GNOME must be able to stop the sharing and report idleness, and one window must be possible."""
        try:
            shell = self.get(SHELL, '/org/gnome/Shell', SHELL, 'ShellVersion')
            screencast = self.get(MUTTER_SCREENCAST, '/org/gnome/Mutter/ScreenCast', MUTTER_SCREENCAST, 'Version')
        except GLib.Error:
            return 'no-independent-stop'
        if not isinstance(shell, str) or not shell or not isinstance(screencast, int) or screencast < 1:
            return 'no-independent-stop'
        try:
            self.idle_call('GetIdletime', None, '(t)')
        except GLib.Error:
            return 'no-idle-monitor'
        try:
            version = self.get(DESKTOP, DESKTOP_PATH, SCREENCAST, 'version')
            types = self.get(DESKTOP, DESKTOP_PATH, SCREENCAST, 'AvailableSourceTypes')
        except GLib.Error:
            return 'missing-portal'
        # persist_mode=0 exists from version 4, source_type in the streams from version 3.
        if version < 4:
            return 'missing-portal'
        if not types & SOURCE_WINDOW:
            return 'no-window-source'
        return None

    def begin(self):
        self.bus.connect('closed', lambda *_: self.end('portal-error'))
        Gio.bus_watch_name_on_connection(self.bus, DESKTOP, Gio.BusNameWatcherFlags.NONE, None, lambda *_: self.end('portal-closed'))
        for name in (SHELL, MUTTER_SCREENCAST, IDLE_MONITOR):
            Gio.bus_watch_name_on_connection(self.bus, name, Gio.BusNameWatcherFlags.NONE, None, lambda *_: self.end('gnome-lost'))
        self.bus.signal_subscribe('org.gnome.ScreenSaver', 'org.gnome.ScreenSaver', 'ActiveChanged', '/org/gnome/ScreenSaver', None,
                                  Gio.DBusSignalFlags.NONE, self.screensaver)
        self.bus.signal_subscribe(IDLE_MONITOR, IDLE_MONITOR, 'WatchFired', IDLE_PATH, None, Gio.DBusSignalFlags.NONE, self.watch_fired)
        try:
            self.idle_watch = self.idle_call('AddIdleWatch', GLib.Variant('(t)', (IDLE_LIMIT_MS,)), '(u)')
        except GLib.Error:
            self.end('no-idle-monitor')
            return
        session_token = self.token()
        self.ask('CreateSession', lambda token: GLib.Variant('(a{sv})', ({
            'handle_token': GLib.Variant('s', token),
            'session_handle_token': GLib.Variant('s', session_token),
        },)), self.created)

    def watch_fired(self, _conn, _sender, _path, _iface, _signal, params):
        if params.unpack()[0] == self.idle_watch:
            self.end('idle')

    def screensaver(self, _conn, _sender, _path, _iface, _signal, params):
        if params.unpack()[0]:
            self.end('locked')

    def ask(self, method, build, on_success):
        """Calls a portal method that answers through a Request object, subscribed before the call."""
        token = self.token()
        path = f'{DESKTOP_PATH}/request/{self.sender}/{token}'
        self.request = path
        subscription = None

        def responded(_conn, _sender, _path, _iface, _signal, params):
            self.bus.signal_unsubscribe(subscription)
            if self.ended or self.request != path:
                return
            self.request = None
            code, results = params.unpack()
            if code == 0:
                on_success(results)
            else:
                self.end('cancelled' if code == 1 else 'refused')

        def called(_bus, result):
            try:
                handle = self.bus.call_finish(result).unpack()[0]
            except GLib.Error:
                self.end('portal-error')
                return
            if handle != path:
                self.end('portal-error')

        subscription = self.bus.signal_subscribe(DESKTOP, REQUEST, 'Response', path, None, Gio.DBusSignalFlags.NONE, responded)
        self.bus.call(DESKTOP, DESKTOP_PATH, SCREENCAST, method, build(token), GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, -1, None, called)

    def created(self, results):
        session = results.get('session_handle')
        if not isinstance(session, str):
            self.end('portal-error')
            return
        self.session = session
        self.bus.signal_subscribe(DESKTOP, SESSION, 'Closed', session, None, Gio.DBusSignalFlags.NONE, lambda *_: self.end('portal-closed'))
        self.ask('SelectSources', lambda token: GLib.Variant('(oa{sv})', (session, {
            'handle_token': GLib.Variant('s', token),
            'types': GLib.Variant('u', SOURCE_WINDOW),
            'multiple': GLib.Variant('b', False),
            'persist_mode': GLib.Variant('u', 0),
        })), self.selected)

    def selected(self, _results):
        self.ask('Start', lambda token: GLib.Variant('(osa{sv})', (self.session, '', {'handle_token': GLib.Variant('s', token)})), self.chosen)
        event('selecting')

    def chosen(self, results):
        streams = results.get('streams')
        if not isinstance(streams, list) or len(streams) != 1:
            self.end('invalid-source')
            return
        node, properties = streams[0]
        # A screen, a virtual monitor or an unknown type would show more than the chosen window.
        if properties.get('source_type') != SOURCE_WINDOW or not isinstance(node, int):
            self.end('invalid-source')
            return
        event('started')
        self.bus.call_with_unix_fd_list(DESKTOP, DESKTOP_PATH, SCREENCAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})),
                                        GLib.VariantType('(h)'), Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None, None,
                                        lambda bus, result: self.opened(bus, result, node))

    def opened(self, bus, result, node):
        if self.ended:
            return
        try:
            reply, fds = bus.call_with_unix_fd_list_finish(result)
            fd = fds.get(reply.unpack()[0])
        except GLib.Error:
            self.end('portal-error')
            return
        try:
            self.pipeline = Gst.parse_launch(
                f'pipewiresrc fd={fd} path={node} always-copy=true do-timestamp=true ! {FRAME_QUEUE} '
                f'! videoconvert ! video/x-raw,format=RGBA ! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false')
        except GLib.Error:
            os.close(fd)
            self.end('stream-ended')
            return
        bus_watch = self.pipeline.get_bus()
        bus_watch.add_signal_watch()
        bus_watch.connect('message::eos', lambda *_: self.end('stream-ended'))
        bus_watch.connect('message::error', lambda *_: self.end('stream-ended'))
        self.pipeline.get_by_name('sink').connect('new-sample', self.sample)
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self.end('stream-ended')
            return

    def sample(self, sink):
        sample = sink.emit('pull-sample')
        if sample is None:
            return Gst.FlowReturn.EOS
        caps = sample.get_caps().get_structure(0)
        width, height = caps.get_int('width')[1], caps.get_int('height')[1]
        buffer = sample.get_buffer()
        ok, info = buffer.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        data = bytes(info.data)
        buffer.unmap(info)
        try:
            # A size other than width × height × 4 means padded rows or another format: never guess.
            if caps.get_string('format') != 'RGBA':
                raise ValueError('not RGBA')
            jpeg = encode(data, width, height)
        except ValueError:
            GLib.idle_add(self.end, 'stream-ended')
            return Gst.FlowReturn.ERROR
        # While this streaming thread waits, the leaky queue keeps the newest raw frame.
        self.resume_stream.clear()
        if self.ended:
            return Gst.FlowReturn.FLUSHING
        GLib.idle_add(self.flush_frame, jpeg)
        self.resume_stream.wait()
        return Gst.FlowReturn.OK

    def flush_frame(self, jpeg):
        if not self.ended:
            try:
                if jpeg is not None:
                    send(FRAME, jpeg)
                GLib.timeout_add(1000 // MAX_FPS, self.resume_stream.set)
            except OSError:
                self.end('stopped')
        return False

    def end(self, reason):
        if self.ended:
            return
        self.ended = True
        self.resume_stream.set()
        if self.pipeline is not None:
            self.pipeline.set_state(Gst.State.NULL)
        for path, interface in ((self.request, REQUEST), (self.session, SESSION)):
            if path is None:
                continue
            try:
                self.bus.call_sync(DESKTOP, path, interface, 'Close', None, None, Gio.DBusCallFlags.NONE, 1000, None)
            except GLib.Error:
                pass
        try:
            event('ended', reason=reason)
        except OSError:
            pass
        self.loop.quit()


def main():
    reason = unavailable()
    if reason:
        event('ended', reason=reason)
        return
    loop = GLib.MainLoop()
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    except GLib.Error:
        event('ended', reason='missing-portal')
        return
    share = Share(bus, loop)
    reason = share.refusal()
    if reason:
        event('ended', reason=reason)
        return
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        GLib.unix_signal_add(GLib.PRIORITY_HIGH, signum, lambda: share.end('stopped') or False)
    # The main process never writes: end of file, or anything at all, means stop.
    GLib.io_add_watch(sys.stdin.fileno(), GLib.PRIORITY_HIGH, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, lambda *_: share.end('stopped') or False)
    share.begin()
    if not share.ended:
        loop.run()


if __name__ == '__main__':
    main()
