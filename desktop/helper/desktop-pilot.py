#!/usr/bin/python3 -I
"""Lets the Bot see one GNOME screen and act on it with a virtual pointer and keyboard, after the person agrees.

The Electron main process starts this helper, writes commands on its standard input, one JSON object per line,
and reads its standard output, a stream of messages framed as a 4-byte big-endian length, a kind byte, then the payload:

  J  a JSON event:
       {"event": "consenting"}                          GNOME shows its dialog
       {"event": "started", "width", "height", "logicalWidth", "logicalHeight", "shortcut"}
       {"event": "frame", "id", "image", "width", "height", "pointer": [x, y] or null, "ageMs"}, always followed by one F;
                                                        "image": the random name a gesture gives back as "seen"
       {"event": "ready", "id"}                         the place of this gesture still looks like its image: it waits for "go"
       {"event": "done", "id", "outcome": "done" | "refused" | "cut", "reason"}
       {"event": "held", "id", "shortcut"}              the pause started; "shortcut": GNOME accepted the confirm shortcut
       {"event": "confirm", "at"}                       the confirm shortcut during a pause; "at": when its keys went down, as GNOME says
       {"event": "keys", "up"}                          during a pause: false while the confirm shortcut waits for a release, then true
       {"event": "pointer", "shared"}                   after "resume": false while the pointer is not on the shared screen, then true
       {"event": "armed", "id"}                         the pause is over, a hand is seen again
       {"event": "ended", "reason"}                     always the last event
  F  one JPEG image of the shared screen

Commands: {"op": "frame", "id"}, {"op": "gesture", "id", "gesture": {...}}, {"op": "go", "id"} or {"op": "drop", "id"} after
"ready", {"op": "hold", "id"}, {"op": "resume", "id"}, {"op": "stop"}. The end of standard input, SIGTERM, or anything malformed stops the helper.

The helper asks the RemoteDesktop portal for a keyboard and a pointer and the ScreenCast portal for one monitor with the
pointer as metadata (persist_mode=0: no restore token is ever asked for or kept). It reads the PipeWire stream itself,
through libpipewire, because GStreamer drops the buffers that only carry a pointer move. Every coordinate is in pixels
of the shared image, the space Mutter uses for a monitor stream. Once the helper has moved the pointer, a pointer
position that is neither where it was sent nor where it was before is a person's hand: the helper stops at once,
releases what it pressed, and sends nothing more. A pointer that leaves the shared screen for another monitor is a hand
too: the Bot never sends it there. It also stops on the stop shortcut (GlobalShortcuts portal, when GNOME accepts it),
when GNOME closes the session, when GNOME Shell or the portal leaves, when the screen locks, and on any doubt. Between
"hold" and "armed", the person answers a question of EzraBot with their own mouse and keyboard: a hand does not end the
session, and no gesture or image leaves. The helper never presses the keys of its two shortcuts.

A gesture may name the image it was decided from: "seen": {"image", "zone"?}, "zone" being {"x", "y", "width", "height"}.
It then leaves only if the place around its point, with this zone, still looks like that image. A gesture of the keyboard
has no point: its place is the zone, or the whole screen. Otherwise it is refused as "changed" before any input, the
pointer included. The comparison takes time, so EzraBot then checks its right to act again: the gesture leaves on "go", and
is refused when "go" does not come. The pixels of the last images stay in the memory of this process, and go with the session.
Nothing is written to disk; text, screen content and window titles are never printed.
"""
import ctypes
import io
import json
import os
import re
import secrets
import signal
import struct
import sys
import threading
import time

EVENT = ord('J')
FRAME = ord('F')
OUT = sys.stdout.buffer

DESKTOP = 'org.freedesktop.portal.Desktop'
DESKTOP_PATH = '/org/freedesktop/portal/desktop'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
SCREENCAST = 'org.freedesktop.portal.ScreenCast'
SHORTCUTS = 'org.freedesktop.portal.GlobalShortcuts'
REGISTRY = 'org.freedesktop.host.portal.Registry'
REQUEST = 'org.freedesktop.portal.Request'
SESSION = 'org.freedesktop.portal.Session'
SHELL = 'org.gnome.Shell'
MUTTER_SCREENCAST = 'org.gnome.Mutter.ScreenCast'
APP_ID = 'ezrabot'
KEYBOARD, POINTER = 1, 2
SOURCE_MONITOR = 1
CURSOR_METADATA = 4
STOP_SHORTCUT = 'stop'
STOP_TRIGGER = 'CTRL+ALT+B'
CONFIRM_SHORTCUT = 'confirm'
CONFIRM_TRIGGER = 'CTRL+ALT+O'
# The Bot never presses these with Ctrl and Alt: only the person confirms or stops.
PERSON_KEYS = ('o', 'b')
# Ends by the person's own act. The gesture they cut says so: "ended" comes only once the sessions are closed.
PERSON_ENDS = ('human', 'shortcut')
CALL_TIMEOUT_MS = 5000
FIRST_FRAME_S = 5
JPEG_QUALITY = 70
# The longest and the shortest side of the image the Bot sees. GPT-5.1 brings the shortest side to 768 pixels, Claude the longest to
# 1568 and the whole to 1568 squares of 28 pixels: a larger image would be reduced again, and the Bot's coordinates would be off.
SHOWN_LONG, SHOWN_SHORT = 1456, 768
MAX_LINE = 8192
# A pointer this close to where it was sent counts as there: Mutter rounds positions to whole pixels.
NEAR_PX = 2
# After a pause, the watch starts again once the pointer stayed at one place of the shared screen this long. At the limit, a
# hand still moves or the pointer is where no hand can be seen: the session ends, as for any hand.
STILL_S = 0.7
RESUME_LIMIT_S = 5
RESUME_POLL_MS = 50
# The images a gesture may name: the last one, and the one before, since EzraBot may read a new image between the person's
# yes and the gesture. The time covers the choice of the gesture, the longest question (90 s) and its approval (15 s).
IMAGES_KEPT = 2
IMAGE_MAX_S = 180
# Mutter sends nothing while the screen stays the same, so silence proves nothing: Capture.renew makes it send a new image.
# After this delay without one, the gesture is refused.
RENEW_S = 0.25
# While its stream restarts, Mutter does not send the pointer. The new image says where the pointer is. When it was made later
# than this, a hand could have come and gone unseen: the gesture is refused. Asking again would not show that hand either.
# In ordinary times, a position waits up to 50 ms.
UNWATCHED_S = 0.1
# A gesture leaves at most this long after Mutter made the image that shows its place unchanged.
FRESH_S = 0.5
# A place that differs is compared again with each new image for this long: one period of GNOME's blinking text cursor.
BLINK_S = 1.3
# After a question, EzraBot's widget may still cover the place while it shrinks back.
UNCOVER_S = 1.5
BTN = {'left': 0x110, 'right': 0x111}
VERTICAL, HORIZONTAL = 0, 1
MAX_TEXT = 200
MAX_SCROLL = 20
MAX_KEYS = 4
IMAGE_NAME = re.compile(r'[A-Za-z0-9_-]{16}')
KEYSYMS = {
    'ctrl': 0xffe3, 'alt': 0xffe9, 'shift': 0xffe1, 'super': 0xffeb, 'enter': 0xff0d, 'tab': 0xff09, 'escape': 0xff1b,
    'backspace': 0xff08, 'delete': 0xffff, 'up': 0xff52, 'down': 0xff54, 'left': 0xff51, 'right': 0xff53, 'home': 0xff50,
    'end': 0xff57, 'pageup': 0xff55, 'pagedown': 0xff56, 'space': 0x20, **{f'f{n}': 0xffbd + n for n in range(1, 13)},
}


# Set by main: ends the session once EzraBot no longer reads.
on_output_lost = None


def send(kind, payload):
    """Writes one message. A write that fails means EzraBot is gone: the session ends, and what follows goes nowhere."""
    try:
        OUT.write(struct.pack('>IB', len(payload), kind) + payload)
        OUT.flush()
    except OSError:
        # Later writes, and the flush at exit, land in /dev/null.
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, OUT.fileno())
        os.close(devnull)
        if on_output_lost:
            on_output_lost()


def event(name, **fields):
    send(EVENT, json.dumps({'event': name, **fields}).encode())


try:
    import gi
    gi.require_version('GLib', '2.0')
    gi.require_version('Gio', '2.0')
    from gi.repository import Gio, GLib
    from PIL import Image, ImageChops
    PW = ctypes.CDLL('libpipewire-0.3.so.0')
except (ImportError, ValueError, OSError):
    PW = None


def keysym(char):
    """The X keysym of one typed character: Latin-1 keysyms equal their code point, the rest are Unicode keysyms."""
    code = ord(char)
    if char == '\n':
        return KEYSYMS['enter']
    if 0x20 <= code <= 0x7e or 0xa0 <= code <= 0xff:
        return code
    return 0x01000000 | code


def person_chord(keys):
    """The keys of the confirm or the stop shortcut, in any order and with any other key: GNOME acts once they are down together."""
    return 'ctrl' in keys and 'alt' in keys and any(isinstance(key, str) and key.lower() in PERSON_KEYS for key in keys)


def whole(value, low, high):
    """An integer from `low` to `high`. JSON's true and false are integers for Python."""
    return type(value) is int and low <= value <= high


def printable(text):
    return all(char == '\n' or (ord(char) >= 0x20 and not 0x7f <= ord(char) < 0xa0) for char in text)


# ---- PipeWire through ctypes: one video stream, its frames and the pointer metadata ----

POD_ID, POD_INT, POD_RECT, POD_FRAC, POD_OBJECT, POD_CHOICE = 3, 4, 10, 11, 15, 19
CHOICE_RANGE, CHOICE_ENUM, CHOICE_FLAGS = 1, 3, 4
OBJ_FORMAT, OBJ_BUFFERS, OBJ_META = 0x40003, 0x40004, 0x40005
PARAM_ENUM_FORMAT, PARAM_FORMAT, PARAM_BUFFERS, PARAM_META = 3, 4, 5, 6
FORMAT_MEDIA_TYPE, FORMAT_MEDIA_SUBTYPE = 1, 2
VIDEO_FORMAT, VIDEO_SIZE, VIDEO_FRAMERATE, VIDEO_MAX_FRAMERATE = 0x20001, 0x20003, 0x20004, 0x20005
MEDIA_VIDEO, SUBTYPE_RAW = 2, 1
RGBX, BGRX, RGBA, BGRA = 7, 8, 11, 12
RAW_MODES = {BGRX: 'BGRX', BGRA: 'BGRX', RGBX: 'RGBX', RGBA: 'RGBX'}
BUFFERS_BUFFERS, BUFFERS_BLOCKS, BUFFERS_SIZE, BUFFERS_STRIDE, BUFFERS_DATATYPE = 1, 2, 3, 4, 6
META_TYPE, META_SIZE = 1, 2
META_HEADER, META_CURSOR = 1, 5
DATA_MEMPTR, DATA_MEMFD = 1, 2
STREAM_ERROR, STREAM_UNCONNECTED, STREAM_STREAMING = -1, 0, 3
FLAG_AUTOCONNECT, FLAG_MAP_BUFFERS, FLAG_DRIVER = 1 << 0, 1 << 2, 1 << 3
DIRECTION_INPUT, DIRECTION_OUTPUT = 0, 1
ANY_NODE = 0xffffffff
# Mutter sends the pointer at most this often, and only when it moves: the delay before a hand is seen.
MAX_FPS = 30


def cursor_meta_size(width, height):
    """struct spa_meta_cursor (28 bytes), struct spa_meta_bitmap (20 bytes), then the sprite."""
    return 48 + width * height * 4


def pod(kind, body):
    return struct.pack('<II', len(body), kind) + body + b'\0' * (-len(body) % 8)


def pod_id(value):
    return pod(POD_ID, struct.pack('<I', value))


def pod_int(value):
    return pod(POD_INT, struct.pack('<i', value))


def pod_choice(choice, child, fmt, values):
    return pod(POD_CHOICE, struct.pack('<IIII', choice, 0, struct.calcsize(fmt), child) + b''.join(struct.pack(fmt, *value) for value in values))


def pod_object(kind, param, props):
    return pod(POD_OBJECT, struct.pack('<II', kind, param) + b''.join(struct.pack('<II', key, 0) + value for key, value in props))


def video_format(fixed=None, max_fps=MAX_FPS):
    """EnumFormat of a raw video stream: any size and RGB layout for a consumer, one exact size for a producer."""
    formats = pod_id(BGRX) if fixed else pod_choice(CHOICE_ENUM, POD_ID, '<I', [(BGRX,), (BGRX,), (BGRA,), (RGBX,), (RGBA,)])
    size = pod(POD_RECT, struct.pack('<II', *fixed)) if fixed else pod_choice(CHOICE_RANGE, POD_RECT, '<II', [(1920, 1080), (1, 1), (16384, 16384)])
    return pod_object(OBJ_FORMAT, PARAM_ENUM_FORMAT, [
        (FORMAT_MEDIA_TYPE, pod_id(MEDIA_VIDEO)), (FORMAT_MEDIA_SUBTYPE, pod_id(SUBTYPE_RAW)), (VIDEO_FORMAT, formats), (VIDEO_SIZE, size),
        (VIDEO_FRAMERATE, pod(POD_FRAC, struct.pack('<II', 0, 1))),
        (VIDEO_MAX_FRAMERATE, pod_choice(CHOICE_RANGE, POD_FRAC, '<II', [(max_fps, 1), (1, 1), (max_fps, 1)])),
    ])


def read_pod(raw, at):
    size, kind = struct.unpack_from('<II', raw, at)
    return kind, raw[at + 8:at + 8 + size], at + 8 + size + (-size % 8)


def parse_format(raw):
    """(format, width, height) of a negotiated Format object. A Choice keeps its default, its first value."""
    _, body, _ = read_pod(raw, 0)
    props = {}
    at = 8
    while at + 8 <= len(body):
        key = struct.unpack_from('<I', body, at)[0]
        kind, value, at = read_pod(body, at + 8)
        if kind == POD_CHOICE:
            value = value[16:]
        props[key] = value
    return struct.unpack_from('<I', props[VIDEO_FORMAT])[0], *struct.unpack_from('<II', props[VIDEO_SIZE])


class Pod(ctypes.Structure):
    _fields_ = [('size', ctypes.c_uint32), ('type', ctypes.c_uint32)]


class Chunk(ctypes.Structure):
    _fields_ = [('offset', ctypes.c_uint32), ('size', ctypes.c_uint32), ('stride', ctypes.c_int32), ('flags', ctypes.c_int32)]


class Data(ctypes.Structure):
    _fields_ = [('type', ctypes.c_uint32), ('flags', ctypes.c_uint32), ('fd', ctypes.c_int64), ('mapoffset', ctypes.c_uint32),
                ('maxsize', ctypes.c_uint32), ('data', ctypes.c_void_p), ('chunk', ctypes.POINTER(Chunk))]


class Meta(ctypes.Structure):
    _fields_ = [('type', ctypes.c_uint32), ('size', ctypes.c_uint32), ('data', ctypes.c_void_p)]


class SpaBuffer(ctypes.Structure):
    _fields_ = [('n_metas', ctypes.c_uint32), ('n_datas', ctypes.c_uint32), ('metas', ctypes.POINTER(Meta)), ('datas', ctypes.POINTER(Data))]


class PwBuffer(ctypes.Structure):
    _fields_ = [('buffer', ctypes.POINTER(SpaBuffer)), ('user_data', ctypes.c_void_p), ('size', ctypes.c_uint64),
                ('requested', ctypes.c_uint64), ('time', ctypes.c_uint64)]


class Cursor(ctypes.Structure):
    _fields_ = [('id', ctypes.c_uint32), ('flags', ctypes.c_uint32), ('x', ctypes.c_int32), ('y', ctypes.c_int32),
                ('hotspot_x', ctypes.c_int32), ('hotspot_y', ctypes.c_int32), ('bitmap_offset', ctypes.c_uint32)]


# Set on a frame whose pixels are not to be trusted: SPA_CHUNK_FLAG_CORRUPTED and SPA_META_HEADER_FLAG_CORRUPTED.
# SPA_CHUNK_FLAG_EMPTY: the frame shows nothing.
CHUNK_CORRUPTED, CHUNK_EMPTY, HEADER_CORRUPTED = 1 << 0, 1 << 1, 1 << 1


class Header(ctypes.Structure):
    """struct spa_meta_header. `pts`: when Mutter began this image, in nanoseconds of CLOCK_MONOTONIC."""
    _fields_ = [('flags', ctypes.c_uint32), ('offset', ctypes.c_uint32), ('pts', ctypes.c_int64), ('dts_offset', ctypes.c_int64), ('seq', ctypes.c_uint64)]


VOID_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p)
STATE_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_char_p)
PARAM_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(Pod))


class StreamEvents(ctypes.Structure):
    """struct pw_stream_events, version 2."""
    _fields_ = [('version', ctypes.c_uint32), ('destroy', VOID_CB), ('state_changed', STATE_CB), ('control_info', ctypes.c_void_p),
                ('io_changed', ctypes.c_void_p), ('param_changed', PARAM_CB), ('add_buffer', ctypes.c_void_p), ('remove_buffer', ctypes.c_void_p),
                ('process', VOID_CB), ('drained', ctypes.c_void_p), ('command', ctypes.c_void_p), ('trigger_done', ctypes.c_void_p)]


def bind_pipewire():
    P = ctypes.c_void_p
    for name, result, args in [
        ('pw_init', None, [P, P]), ('pw_thread_loop_new', P, [ctypes.c_char_p, P]), ('pw_thread_loop_get_loop', P, [P]),
        ('pw_thread_loop_start', ctypes.c_int, [P]), ('pw_thread_loop_stop', None, [P]), ('pw_thread_loop_destroy', None, [P]),
        ('pw_thread_loop_lock', None, [P]), ('pw_thread_loop_unlock', None, [P]),
        ('pw_context_new', P, [P, P, ctypes.c_size_t]), ('pw_context_destroy', None, [P]),
        ('pw_context_connect_fd', P, [P, ctypes.c_int, P, ctypes.c_size_t]), ('pw_context_connect', P, [P, P, ctypes.c_size_t]),
        ('pw_core_disconnect', ctypes.c_int, [P]),
        ('pw_stream_new', P, [P, ctypes.c_char_p, P]), ('pw_stream_destroy', None, [P]), ('pw_stream_disconnect', ctypes.c_int, [P]),
        ('pw_stream_add_listener', None, [P, P, ctypes.POINTER(StreamEvents), P]),
        ('pw_stream_connect', ctypes.c_int, [P, ctypes.c_int, ctypes.c_uint32, ctypes.c_int, ctypes.POINTER(P), ctypes.c_uint32]),
        ('pw_stream_update_params', ctypes.c_int, [P, ctypes.POINTER(P), ctypes.c_uint32]),
        ('pw_stream_dequeue_buffer', ctypes.POINTER(PwBuffer), [P]), ('pw_stream_queue_buffer', ctypes.c_int, [P, ctypes.POINTER(PwBuffer)]),
        ('pw_stream_set_active', ctypes.c_int, [P, ctypes.c_bool]),
        ('pw_stream_trigger_process', ctypes.c_int, [P]), ('pw_stream_get_node_id', ctypes.c_uint32, [P]),
    ]:
        function = getattr(PW, name)
        function.restype, function.argtypes = result, args
    PW.pw_properties_new.restype = P
    PW.pw_init(None, None)


def pod_array(pods):
    """A `const struct spa_pod **` that stays valid as long as the returned list lives."""
    keep = [ctypes.create_string_buffer(raw, len(raw)) for raw in pods]
    return keep, (ctypes.c_void_p * len(keep))(*[ctypes.cast(buffer, ctypes.c_void_p) for buffer in keep])


def find_meta(spa, kind, size):
    for index in range(spa.n_metas):
        meta = spa.metas[index]
        if meta.type == kind and meta.size >= size:
            return meta.data
    return None


class VideoStream:
    """A PipeWire video stream on its own thread loop. Subclasses give the properties, the params and `process`."""

    def __init__(self, name, fd, target, flags, direction, enum_format):
        self.loop = PW.pw_thread_loop_new(name.encode(), None)
        self.context = PW.pw_context_new(PW.pw_thread_loop_get_loop(self.loop), None, 0)
        self.hook = ctypes.create_string_buffer(128)
        self.events = StreamEvents(version=2, state_changed=STATE_CB(self._state), param_changed=PARAM_CB(self._param), process=VOID_CB(self._process))
        self.format = None
        self.stream = None
        self.core = None
        PW.pw_thread_loop_lock(self.loop)
        try:
            PW.pw_thread_loop_start(self.loop)
            self.core = PW.pw_context_connect_fd(self.context, fd, None, 0) if fd is not None else PW.pw_context_connect(self.context, None, 0)
            if not self.core:
                raise OSError('PipeWire refused the connection')
            pairs = [item.encode() for pair in self.properties().items() for item in pair]
            self.stream = PW.pw_stream_new(self.core, name.encode(), PW.pw_properties_new(*pairs, None))
            PW.pw_stream_add_listener(self.stream, self.hook, ctypes.byref(self.events), None)
            _keep, params = pod_array([enum_format])
            if PW.pw_stream_connect(self.stream, direction, target, flags, params, 1) < 0:
                raise OSError('PipeWire refused the stream')
        finally:
            PW.pw_thread_loop_unlock(self.loop)

    def _state(self, _data, _old, state, _error):
        self.state_changed(state)

    def _param(self, _data, kind, param):
        if kind != PARAM_FORMAT or not param:
            return
        self.format = parse_format(ctypes.string_at(param, 8 + param.contents.size))
        keep, params = pod_array(self.buffer_params(*self.format[1:]))
        PW.pw_stream_update_params(self.stream, params, len(keep))

    def _process(self, _data):
        self.process()

    def state_changed(self, state):
        pass

    def locked(self, action):
        PW.pw_thread_loop_lock(self.loop)
        try:
            return action()
        finally:
            PW.pw_thread_loop_unlock(self.loop)

    def close(self):
        """Disconnects and frees everything. Called once, never from the stream's own thread."""
        if self.stream:
            self.locked(lambda: (PW.pw_stream_disconnect(self.stream), PW.pw_stream_destroy(self.stream)))
            self.stream = None
        if self.core:
            self.locked(lambda: PW.pw_core_disconnect(self.core))
            self.core = None
        PW.pw_thread_loop_stop(self.loop)
        PW.pw_context_destroy(self.context)
        PW.pw_thread_loop_destroy(self.loop)


class Capture(VideoStream):
    """Reads the shared screen. Holds the newest full frame until the next; a buffer with only the pointer goes back at once."""

    def __init__(self, fd, node, on_cursor, on_frame, on_lost):
        self.on_cursor, self.on_frame, self.on_lost = on_cursor, on_frame, on_lost
        self.lock = threading.Condition()
        self.held = None
        self.held_at = 0.0
        # When Mutter made the held frame, or 0 when that proves nothing.
        self.made = 0.0
        self.renewing = False
        self.closing = False
        self.streaming = False
        super().__init__('ezrabot-pilote', fd, node, FLAG_AUTOCONNECT | FLAG_MAP_BUFFERS, DIRECTION_INPUT, video_format())

    def properties(self):
        return {'media.type': 'Video', 'media.category': 'Capture', 'media.role': 'Screen'}

    def buffer_params(self, _width, _height):
        return [
            pod_object(OBJ_BUFFERS, PARAM_BUFFERS, [
                (BUFFERS_BUFFERS, pod_choice(CHOICE_RANGE, POD_INT, '<i', [(8,), (3,), (16,)])),
                (BUFFERS_DATATYPE, pod_choice(CHOICE_FLAGS, POD_INT, '<i', [((1 << DATA_MEMFD) | (1 << DATA_MEMPTR),)])),
            ]),
            pod_object(OBJ_META, PARAM_META, [(META_TYPE, pod_id(META_HEADER)), (META_SIZE, pod_int(ctypes.sizeof(Header)))]),
            pod_object(OBJ_META, PARAM_META, [(META_TYPE, pod_id(META_CURSOR)), (META_SIZE, pod_choice(CHOICE_RANGE, POD_INT, '<i', [
                (cursor_meta_size(64, 64),), (cursor_meta_size(1, 1),), (cursor_meta_size(384, 384),)]))]),
        ]

    def state_changed(self, state):
        if state == STREAM_STREAMING:
            self.streaming, self.renewing = True, False
        elif state == STREAM_ERROR or (state == STREAM_UNCONNECTED and self.streaming):
            self.on_lost()

    def process(self):
        while True:
            buffer = PW.pw_stream_dequeue_buffer(self.stream)
            if not buffer:
                return
            spa = buffer.contents.buffer.contents
            cursor = find_meta(spa, META_CURSOR, ctypes.sizeof(Cursor))
            if cursor:
                meta = Cursor.from_address(cursor)
                # id 0: Mutter does not show the pointer on this screen. It is on another monitor.
                self.on_cursor(OFF if meta.id == 0 else (meta.x, meta.y))
            data = spa.datas[0] if spa.n_datas else None
            header = find_meta(spa, META_HEADER, ctypes.sizeof(Header))
            header = Header.from_address(header) if header else None
            full = self.whole_frame(data, header)
            made = header.pts / 1e9 if header else 0.0
            with self.lock:
                if full:
                    stale, self.held, self.held_at = self.held, buffer, time.monotonic()
                    self.made = 0.0 if self.renewing or made > self.held_at else made
                    self.lock.notify_all()
                else:
                    stale = buffer
                if stale:
                    PW.pw_stream_queue_buffer(self.stream, stale)
            if full:
                self.on_frame()

    def whole_frame(self, data, header):
        """Whether a buffer holds every row of the screen, and nothing says that its pixels are corrupted."""
        if data is None or not data.data or self.format is None or (header and header.flags & HEADER_CORRUPTED):
            return False
        chunk, (_, width, height) = data.chunk.contents, self.format
        size = chunk.stride * (height - 1) + width * 4
        return not chunk.flags & (CHUNK_CORRUPTED | CHUNK_EMPTY) and chunk.stride >= width * 4 and size <= chunk.size <= data.maxsize - chunk.offset

    def renew(self):
        """
        Makes Mutter send a full image, even of a screen that does not change, and returns when it was asked. A stream that
        starts again redraws the whole screen in Mutter, and the image says when it was made. One that arrives before the
        stream started again does not count: the pointer is unwatched between the two.
        """
        def restart():
            self.renewing = True
            asked = time.monotonic()
            PW.pw_stream_set_active(self.stream, False)
            PW.pw_stream_set_active(self.stream, True)
            return asked
        return self.locked(restart)

    def newer(self, than, until):
        """
        When the held frame was made, once it was after `than`. None at the end, or when no such frame came by `until`: a thread
        that wakes up late may find one that came after.
        """
        with self.lock:
            self.lock.wait_for(lambda: self.closing or self.made > than, max(0.0, until - time.monotonic()))
            return self.made if self.made > than and self.held_at <= until and not self.closing else None

    def wake(self):
        with self.lock:
            self.closing = True
            self.lock.notify_all()

    def snapshot(self, top=0, bottom=None):
        """The rows from `top` to `bottom` of the held frame, or None: (raw mode, width, height, stride, bytes, seconds since it came, when made)."""
        def copy():
            with self.lock:
                if not self.held or not self.format:
                    return None
                data = self.held.contents.buffer.contents.datas[0]
                chunk = data.chunk.contents
                fmt, width, height = self.format
                first, end = top * chunk.stride, min(chunk.size, (height if bottom is None else bottom) * chunk.stride)
                rows = bytearray(max(0, end - first))
                # Unlike string_at, memmove lets the other threads run: a whole 4K screen takes several milliseconds.
                if rows:
                    ctypes.memmove((ctypes.c_char * len(rows)).from_buffer(rows), data.data + chunk.offset + first, len(rows))
                return RAW_MODES[fmt], width, height, chunk.stride, rows, time.monotonic() - self.held_at, self.made
        return self.locked(copy)


def picture(snapshot, top=0, bottom=None):
    """The image of a snapshot, or of some of its rows."""
    mode, width, height, stride, raw = snapshot[:5]
    bottom = height if bottom is None else bottom
    return Image.frombuffer('RGB', (width, bottom - top), memoryview(raw)[top * stride:bottom * stride], 'raw', mode, stride, 1)


def shown(image):
    """The image as the Bot sees it: reduced to fit, never enlarged. Its place is always compared with the whole image."""
    ratio = min(1, SHOWN_LONG / max(image.size), SHOWN_SHORT / min(image.size))
    if ratio == 1:
        return image
    # Small text reads as well as with LANCZOS, in half the time: the main loop hears no stop meanwhile.
    return image.resize(tuple(max(1, round(side * ratio)) for side in image.size), Image.Resampling.HAMMING)


def jpeg(image):
    out = io.BytesIO()
    image.save(out, 'JPEG', quality=JPEG_QUALITY)
    return out.getvalue()


# ---- Whether the place a gesture aims at still looks like the image the Bot saw. Sizes are GNOME's logical pixels ----

# In the target and in the zone, no colour may differ by more than this, out of 255: less cannot be read.
TARGET_CONTRAST = 8
# What a point aims at: this far on each side, and above and below. A row of a list and a button both fit.
TARGET = (160, 24)
# The place also goes this far above and below the target. There, a difference up to CONTRAST is no change, such as the tint of a
# button under the pointer, and a small animation may change this many squares of CELL pixels: 24 x 24 pixels touch 4 x 4 of them.
AROUND = 56
CONTRAST = 24
CELL = 8
MOVING_CELLS = 16
# The comparison goes by bands of this many squares: Pillow keeps the other threads waiting during each call, a stop included.
BAND_CELLS = 8
# A place that would look the same after a move this long proves nothing.
SHIFT = 3


def changed(pair, size, target, scale, wanted):
    """
    Whether two pictures of one place differ in `target`, or around it by more than a small animation. `pair` gives both pictures
    of one part. No longer `wanted`, the place counts as changed.
    """
    width, height = size
    cell = round(CELL * scale)
    moving = 0
    for top in range(0, height, BAND_CELLS * cell):
        bottom = min(height, top + BAND_CELLS * cell)
        if not wanted():
            return True
        difference = ImageChops.difference(*pair((0, top, width, bottom)))
        if target and target[1] < bottom and top < target[3]:
            aimed = difference.crop((target[0], max(target[1], top) - top, target[2], min(target[3], bottom) - top))
            if max(most for _, most in aimed.getextrema()) > TARGET_CONTRAST:
                return True
        red, green, blue = difference.point([255 * (level > CONTRAST) for level in range(256)] * 3).reduce(cell).split()
        moving += sum(ImageChops.lighter(ImageChops.lighter(red, green), blue).histogram()[1:])
        if moving > MOVING_CELLS:
            return True
    return False


def grown(box, dx, dy, size):
    return max(0, box[0] - dx), max(0, box[1] - dy), min(size[0], box[2] + dx), min(size[1], box[3] + dy)


def telling(image, box, scale, wanted):
    """Whether this place shows enough for a small move of its window to be seen, in both directions."""
    shift = round(SHIFT * scale)

    def moves(dx, dy):
        size = box[2] - box[0] - dx, box[3] - box[1] - dy

        def pair(part):
            left, top, right, bottom = (side + box[n % 2] for n, side in enumerate(part))
            return image.crop((left, top, right, bottom)), image.crop((left + dx, top + dy, right + dx, bottom + dy))
        return min(size) > 0 and changed(pair, size, None, scale, wanted)
    return moves(shift, 0) and moves(0, shift)


class Place:
    """What one gesture must find on the screen: the part `box` of the image it names. Its `target` may not change."""

    def __init__(self, image, scale, point, zone, wanted=lambda: True):
        self.image, self.scale, self.wanted = image, scale, wanted
        whole_screen = (0, 0, *image.size)
        target = zone
        if point:
            band = grown((*point, *point), round(TARGET[0] * scale), round(TARGET[1] * scale), image.size)
            target = (*map(min, band[:2], zone[:2]), *map(max, band[2:], zone[2:])) if zone else band
        box = grown(target, 0, round(AROUND * scale), image.size) if point else target or whole_screen
        # A blank place looks like any other blank place: it grows until it shows something, up to the whole screen.
        while box != whole_screen and not telling(image, box, scale, wanted):
            box = grown(box, box[2] - box[0], box[3] - box[1], image.size)
        self.box = box
        self.target = target and tuple(side - box[n % 2] for n, side in enumerate(target))

    def changed(self, snapshot):
        """`snapshot`: the rows of this place on the screen now."""
        left, top, right, bottom = self.box
        if snapshot[1:3] != self.image.size:
            return True

        def pair(part):
            across = left + part[0], left + part[2]
            return (self.image.crop((across[0], top + part[1], across[1], top + part[3])),
                    picture(snapshot, part[1], part[3]).crop((across[0], 0, across[1], part[3] - part[1])))
        return changed(pair, (right - left, bottom - top), self.target, self.scale, self.wanted)


class Images:
    """The last images sent to EzraBot, each under a random name that no other session gives."""

    def __init__(self):
        self.kept = []

    def keep(self, image):
        name = secrets.token_urlsafe(12)
        self.kept = [*self.kept, (name, time.monotonic(), image)][-IMAGES_KEPT:]
        return name

    def find(self, name):
        """The image of this name and the time until which it counts, or None."""
        return next(((image, at + IMAGE_MAX_S) for kept, at, image in self.kept if kept == name and time.monotonic() < at + IMAGE_MAX_S), None)

    def clear(self):
        self.kept = []


# ---- The session: portals, the pointer watch, and the gestures ----

# The pointer position when it is on another monitor than the shared one.
OFF = 'off'
# `Pilot.pause` while the person answers.
HELD = 'held'


def near(a, b):
    if a is None or OFF in (a, b):
        return a == b
    return abs(a[0] - b[0]) <= NEAR_PX and abs(a[1] - b[1]) <= NEAR_PX


class Pilot:
    def __init__(self, bus, loop):
        self.bus = bus
        self.loop = loop
        self.sender = bus.get_unique_name()[1:].replace('.', '_')
        self.tokens = 0
        self.requests = set()
        self.session = None
        self.shortcut_session = None
        self.node = None
        self.logical = None
        self.capture = None
        self.shortcut = False
        self.confirm_shortcut = False
        # GNOME says Activated again, with a fresh time, while the keys of the confirm shortcut stay down, and may stop saying
        # it for a while: a menu of its panel does that. Only Deactivated proves a release. GNOME does not say it when Ctrl or
        # Alt goes up first: the shortcut then waits, and the widget asks for one more press, with O going up first.
        self.confirm_down = False
        self.consenting = False
        self.started = False
        self.ended = False
        self.current = None
        self.pressed = []
        self.pending = b''
        # The pause for a question to the person: None, HELD, or the resume command that waits for a still pointer.
        self.pause = None
        # What the last "pointer" event of this pause said.
        self.shared = True
        # Written by the PipeWire thread, read by the main loop.
        self.watch = threading.Lock()
        self.pointer = None
        # None until the first command: from then on, the pointer may only be where the Bot put it.
        self.allowed = None
        self.hand = False
        # Where the pointer rests, and since when.
        self.rest = None
        self.rest_since = 0.0
        self.images = Images()
        # The thread that compares the place of the current gesture with its image.
        self.looker = None
        # A question just ended: the next gesture may wait for the widget to uncover its place.
        self.uncovering = False

    def token(self):
        self.tokens += 1
        return f'ezrabot{os.getpid()}_{self.tokens}'

    def get(self, bus_name, path, interface, prop):
        reply = self.bus.call_sync(bus_name, path, 'org.freedesktop.DBus.Properties', 'Get', GLib.Variant('(ss)', (interface, prop)),
                                   GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None)
        return reply.unpack()[0]

    def register(self):
        """Names the app to the portal, so GNOME's dialogs say EzraBot. Must come first; an older portal has no registry."""
        try:
            self.bus.call_sync(DESKTOP, DESKTOP_PATH, REGISTRY, 'Register', GLib.Variant('(sa{sv})', (APP_ID, {})), None,
                               Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None)
        except GLib.Error:
            pass

    def refusal(self):
        """Before any dialog: GNOME must be able to stop the session on its own, and the portals must give what is needed."""
        try:
            shell = self.get(SHELL, '/org/gnome/Shell', SHELL, 'ShellVersion')
            screencast = self.get(MUTTER_SCREENCAST, '/org/gnome/Mutter/ScreenCast', MUTTER_SCREENCAST, 'Version')
        except GLib.Error:
            return 'no-independent-stop'
        if not isinstance(shell, str) or not shell or not isinstance(screencast, int) or screencast < 1:
            return 'no-independent-stop'
        try:
            remote_version = self.get(DESKTOP, DESKTOP_PATH, REMOTE, 'version')
            devices = self.get(DESKTOP, DESKTOP_PATH, REMOTE, 'AvailableDeviceTypes')
            cast_version = self.get(DESKTOP, DESKTOP_PATH, SCREENCAST, 'version')
            sources = self.get(DESKTOP, DESKTOP_PATH, SCREENCAST, 'AvailableSourceTypes')
            cursors = self.get(DESKTOP, DESKTOP_PATH, SCREENCAST, 'AvailableCursorModes')
        except GLib.Error:
            return 'missing-portal'
        # persist_mode exists from RemoteDesktop 2, source_type in the streams from ScreenCast 3.
        if remote_version < 2 or cast_version < 3 or devices & (KEYBOARD | POINTER) != KEYBOARD | POINTER:
            return 'missing-portal'
        if not sources & SOURCE_MONITOR:
            return 'no-monitor-source'
        if not cursors & CURSOR_METADATA:
            return 'no-pointer-metadata'
        return None

    # -- portal calls

    def ask(self, interface, method, build, on_success, on_failure=None):
        """Calls a portal method that answers through a Request object, subscribed before the call."""
        token = self.token()
        path = f'{DESKTOP_PATH}/request/{self.sender}/{token}'
        self.requests.add(path)
        subscription = None
        failed = on_failure or (lambda reason: self.end(reason))

        def responded(_conn, _sender, _path, _iface, _signal, params):
            self.bus.signal_unsubscribe(subscription)
            if self.ended or path not in self.requests:
                return
            self.requests.discard(path)
            code, results = params.unpack()
            if code == 0:
                on_success(results)
            else:
                failed('cancelled' if code == 1 else 'refused')

        def called(_bus, result):
            try:
                handle = self.bus.call_finish(result).unpack()[0]
            except GLib.Error:
                if not self.ended and path in self.requests:
                    self.requests.discard(path)
                    self.bus.signal_unsubscribe(subscription)
                    failed('portal-error')
                return
            if handle != path:
                self.end('portal-error')

        subscription = self.bus.signal_subscribe(DESKTOP, REQUEST, 'Response', path, None, Gio.DBusSignalFlags.NONE, responded)
        self.bus.call(DESKTOP, DESKTOP_PATH, interface, method, build(token), GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, -1, None, called)

    def consent_asked(self):
        if not self.consenting:
            self.consenting = True
            event('consenting')

    def begin(self):
        self.bus.connect('closed', lambda *_: self.end('portal-error'))
        Gio.bus_watch_name_on_connection(self.bus, DESKTOP, Gio.BusNameWatcherFlags.NONE, None, lambda *_: self.end('portal-closed'))
        for name in (SHELL, MUTTER_SCREENCAST):
            Gio.bus_watch_name_on_connection(self.bus, name, Gio.BusNameWatcherFlags.NONE, None, lambda *_: self.end('gnome-lost'))
        self.bus.signal_subscribe('org.gnome.ScreenSaver', 'org.gnome.ScreenSaver', 'ActiveChanged', '/org/gnome/ScreenSaver', None,
                                  Gio.DBusSignalFlags.NONE, self.screensaver)
        self.bus.signal_subscribe(DESKTOP, SHORTCUTS, 'Activated', DESKTOP_PATH, None, Gio.DBusSignalFlags.NONE, self.activated)
        self.bus.signal_subscribe(DESKTOP, SHORTCUTS, 'Deactivated', DESKTOP_PATH, None, Gio.DBusSignalFlags.NONE, self.deactivated)
        try:
            self.get(DESKTOP, DESKTOP_PATH, SHORTCUTS, 'version')
        except GLib.Error:
            self.create_remote()
            return
        session_token = self.token()
        self.ask(SHORTCUTS, 'CreateSession', lambda token: GLib.Variant('(a{sv})', ({
            'handle_token': GLib.Variant('s', token), 'session_handle_token': GLib.Variant('s', session_token),
        },)), self.shortcuts_created, lambda _reason: self.create_remote())

    def shortcuts_created(self, results):
        session = results.get('session_handle')
        if not isinstance(session, str):
            self.create_remote()
            return
        self.shortcut_session = session
        self.consent_asked()
        self.ask(SHORTCUTS, 'BindShortcuts', lambda token: GLib.Variant('(oa(sa{sv})sa{sv})', (session, [(name, {
            'description': GLib.Variant('s', description), 'preferred_trigger': GLib.Variant('s', trigger),
        }) for name, description, trigger in (
            (STOP_SHORTCUT, 'Arrêter le Bot sur le bureau', STOP_TRIGGER),
            (CONFIRM_SHORTCUT, 'Confirmer le geste que le Bot demande', CONFIRM_TRIGGER),
        )], '', {'handle_token': GLib.Variant('s', token)})), self.shortcuts_bound, lambda _reason: self.create_remote())

    def shortcuts_bound(self, results):
        bound = results.get('shortcuts')
        names = [entry[0] for entry in bound] if isinstance(bound, list) else []
        self.shortcut, self.confirm_shortcut = STOP_SHORTCUT in names, CONFIRM_SHORTCUT in names
        self.create_remote()

    def activated(self, _conn, _sender, _path, _iface, _signal, params):
        session, shortcut, at = params.unpack()[:3]
        if self.shortcut_session is None or session != self.shortcut_session:
            return
        if shortcut == STOP_SHORTCUT:
            self.end('shortcut')
        elif shortcut == CONFIRM_SHORTCUT:
            pressed, self.confirm_down = not self.confirm_down, True
            if pressed and self.confirm_shortcut and self.pause == HELD:
                event('confirm', at=at)
                event('keys', up=False)

    def deactivated(self, _conn, _sender, _path, _iface, _signal, params):
        session, shortcut = params.unpack()[:2]
        if session == self.shortcut_session and shortcut == CONFIRM_SHORTCUT:
            released, self.confirm_down = self.confirm_down, False
            if released and self.confirm_shortcut and self.pause == HELD:
                event('keys', up=True)

    def screensaver(self, _conn, _sender, _path, _iface, _signal, params):
        if params.unpack()[0]:
            self.end('locked')

    def create_remote(self):
        if self.ended:
            return
        session_token = self.token()
        self.ask(REMOTE, 'CreateSession', lambda token: GLib.Variant('(a{sv})', ({
            'handle_token': GLib.Variant('s', token), 'session_handle_token': GLib.Variant('s', session_token),
        },)), self.created)

    def created(self, results):
        session = results.get('session_handle')
        if not isinstance(session, str):
            self.end('portal-error')
            return
        self.session = session
        self.bus.signal_subscribe(DESKTOP, SESSION, 'Closed', session, None, Gio.DBusSignalFlags.NONE, lambda *_: self.end('portal-closed'))
        self.ask(REMOTE, 'SelectDevices', lambda token: GLib.Variant('(oa{sv})', (session, {
            'handle_token': GLib.Variant('s', token), 'types': GLib.Variant('u', KEYBOARD | POINTER), 'persist_mode': GLib.Variant('u', 0),
        })), self.devices_selected)

    def devices_selected(self, _results):
        self.ask(SCREENCAST, 'SelectSources', lambda token: GLib.Variant('(oa{sv})', (self.session, {
            'handle_token': GLib.Variant('s', token), 'types': GLib.Variant('u', SOURCE_MONITOR), 'multiple': GLib.Variant('b', False),
            'cursor_mode': GLib.Variant('u', CURSOR_METADATA),
        })), self.sources_selected)

    def sources_selected(self, _results):
        self.consent_asked()
        self.ask(REMOTE, 'Start', lambda token: GLib.Variant('(osa{sv})', (self.session, '', {'handle_token': GLib.Variant('s', token)})), self.agreed)

    def agreed(self, results):
        devices = results.get('devices', 0)
        if not isinstance(devices, int) or devices & (KEYBOARD | POINTER) != KEYBOARD | POINTER:
            self.end('no-control')
            return
        streams = results.get('streams')
        if not isinstance(streams, list) or len(streams) != 1:
            self.end('invalid-source')
            return
        node, properties = streams[0]
        size = properties.get('size')
        # A window or a virtual monitor would not match the pointer and the keyboard, which reach the whole desktop.
        if properties.get('source_type') != SOURCE_MONITOR or not isinstance(node, int) or not (isinstance(size, tuple) and len(size) == 2):
            self.end('invalid-source')
            return
        self.node = node
        self.logical = size
        self.bus.call_with_unix_fd_list(DESKTOP, DESKTOP_PATH, SCREENCAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})),
                                        GLib.VariantType('(h)'), Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None, None, self.opened)

    def opened(self, bus, result):
        if self.ended:
            return
        try:
            reply, fds = bus.call_with_unix_fd_list_finish(result)
            fd = fds.get(reply.unpack()[0])
        except GLib.Error:
            self.end('portal-error')
            return
        try:
            self.capture = Capture(fd, self.node, self.seen, lambda: GLib.idle_add(self.first_frame),
                                   lambda: GLib.idle_add(self.end, 'stream-ended'))
        except OSError:
            self.end('stream-ended')
            return
        GLib.timeout_add_seconds(FIRST_FRAME_S, lambda: (self.started or self.end('no-frame')) and False)

    def first_frame(self):
        if self.started or self.ended:
            return False
        snapshot = self.capture.snapshot()
        if snapshot is None:
            return False
        self.started = True
        event('started', width=snapshot[1], height=snapshot[2], logicalWidth=self.logical[0], logicalHeight=self.logical[1], shortcut=self.shortcut)
        return False

    # -- the pointer watch (PipeWire thread)

    def seen(self, position):
        with self.watch:
            self.pointer = position
            if not near(self.rest, position):
                self.rest, self.rest_since = position, time.monotonic()
            if self.allowed is None or self.hand:
                return
            if not self.allowed:
                self.allowed = [self.pointer]
                return
            if near(self.allowed[-1], self.pointer):
                self.allowed = self.allowed[-1:]
                return
            if any(near(point, self.pointer) for point in self.allowed):
                return
            self.hand = True
        GLib.idle_add(self.end, 'human')

    def watching(self):
        """Arms the watch at the first command: the person had time to let go of the mouse after GNOME's dialog."""
        with self.watch:
            if self.allowed is None:
                self.allowed = [self.pointer] if self.pointer else []

    def sending_pointer(self, target):
        """Until Mutter shows the pointer at `target`, its last known place still counts as the Bot's."""
        with self.watch:
            self.allowed = (self.allowed + [target])[-3:]

    # -- the pause for a question to the person

    def hold(self, ident):
        """No gesture runs, and none starts until `armed`. The person's hand is free: the watch stops."""
        if self.current is not None or not self.started or self.pause is not None:
            self.end('protocol')
            return
        with self.watch:
            # A hand already seen ends the session: its end is on its way.
            if self.hand:
                return
            self.allowed = None
        self.pause, self.uncovering = HELD, True
        event('held', id=ident, shortcut=self.confirm_shortcut)
        if self.confirm_shortcut and self.confirm_down:
            event('keys', up=False)

    def resume(self, ident):
        if self.pause != HELD:
            self.end('protocol')
            return
        self.pause, self.shared = ident, True
        GLib.timeout_add(RESUME_POLL_MS, self.rearm, time.monotonic())

    def rearm(self, asked):
        """Arms the watch where the pointer rests, in the same step that sees it rest: no gesture can leave in between."""
        if self.ended:
            return False
        now = time.monotonic()
        with self.watch:
            # On another screen, or never seen, a pointer that moves would look still.
            shared = isinstance(self.pointer, tuple)
            still = shared and now - max(asked, self.rest_since) >= STILL_S
            if still:
                self.allowed = [self.pointer]
        if shared != self.shared:
            self.shared = shared
            event('pointer', shared=shared)
        if still:
            ident, self.pause = self.pause, None
            event('armed', id=ident)
        elif now - asked >= RESUME_LIMIT_S:
            self.end('human')
        return not (still or self.ended)

    # -- commands

    def readable(self, fd, condition):
        if self.ended:
            return False
        try:
            chunk = os.read(fd, 65536) if condition & GLib.IO_IN else b''
        except OSError:
            chunk = b''
        if not chunk:
            self.end('stopped')
            return False
        self.pending += chunk
        while b'\n' in self.pending and not self.ended:
            line, self.pending = self.pending.split(b'\n', 1)
            # An exception here would make GLib drop this watch: the end of input would never be seen.
            try:
                self.command(line)
            except Exception:
                self.end('protocol')
        if len(self.pending) > MAX_LINE:
            self.end('protocol')
        return not self.ended

    def command(self, line):
        try:
            message = json.loads(line)
        except ValueError:
            self.end('protocol')
            return
        op = message.get('op') if isinstance(message, dict) else None
        ident = message.get('id') if isinstance(message, dict) else None
        if op == 'stop' and len(message) == 1:
            self.end('stopped')
            return
        if type(ident) is not int:
            self.end('protocol')
            return
        if op == 'hold' and len(message) == 2:
            self.hold(ident)
            return
        if op == 'resume' and len(message) == 2:
            self.resume(ident)
            return
        # EzraBot sends nothing else during a pause. This is the last guard: the watch is off, so nothing may leave.
        if self.pause is not None and op in ('frame', 'gesture'):
            event('done', id=ident, outcome='refused', reason='busy')
            return
        self.watching()
        if op == 'frame' and len(message) == 2:
            self.frame(ident)
        elif op in ('go', 'drop') and len(message) == 2:
            self.answered(ident, op == 'go')
        elif op == 'gesture' and len(message) == 3:
            self.gesture(ident, message.get('gesture'))
        else:
            self.end('protocol')

    def frame(self, ident):
        snapshot = self.capture.snapshot() if self.started and self.capture else None
        if snapshot is None:
            event('done', id=ident, outcome='refused', reason='no_frame')
            return
        with self.watch:
            pointer = list(self.pointer) if isinstance(self.pointer, tuple) else None
        image = picture(snapshot)
        payload = jpeg(shown(image))
        event('frame', id=ident, image=self.images.keep(image), width=snapshot[1], height=snapshot[2], pointer=pointer, ageMs=round(snapshot[5] * 1000))
        send(FRAME, payload)

    def steps(self, gesture, width, height):
        """The D-Bus calls of one gesture, or None when it is malformed. Every press is followed by its release."""
        if not isinstance(gesture, dict):
            return None
        kind = gesture.get('kind')

        def point():
            x, y = gesture.get('x'), gesture.get('y')
            if not (whole(x, 0, width - 1) and whole(y, 0, height - 1)):
                return None
            return [('move', (x, y))]

        if kind == 'move' and set(gesture) == {'kind', 'x', 'y'}:
            return point()
        if kind == 'click' and set(gesture) == {'kind', 'x', 'y', 'button', 'count'}:
            button, count = BTN.get(gesture.get('button')), gesture.get('count')
            moved = point()
            if moved is None or button is None or not whole(count, 1, 2) or (count == 2 and button != BTN['left']):
                return None
            return moved + [('button', (button, 1)), ('button', (button, 0))] * count
        if kind == 'scroll' and set(gesture) == {'kind', 'x', 'y', 'dx', 'dy'}:
            dx, dy = gesture.get('dx'), gesture.get('dy')
            moved = point()
            if moved is None or not all(whole(d, -MAX_SCROLL, MAX_SCROLL) for d in (dx, dy)) or dx == dy == 0:
                return None
            return moved + ([('axis', (VERTICAL, dy))] if dy else []) + ([('axis', (HORIZONTAL, dx))] if dx else [])
        if kind == 'keys' and set(gesture) == {'kind', 'keys'}:
            keys = gesture.get('keys')
            if not isinstance(keys, list) or not 1 <= len(keys) <= MAX_KEYS or person_chord(keys):
                return None
            syms = [KEYSYMS.get(key) if isinstance(key, str) and len(key) > 1 else keysym(key) if isinstance(key, str) and len(key) == 1 and printable(key) else None
                    for key in keys]
            if None in syms or len(set(syms)) != len(syms):
                return None
            return [('key', (sym, 1)) for sym in syms] + [('key', (sym, 0)) for sym in reversed(syms)]
        if kind == 'type' and set(gesture) == {'kind', 'text'}:
            text = gesture.get('text')
            if not isinstance(text, str) or not 1 <= len(text) <= MAX_TEXT or not printable(text):
                return None
            return [step for char in text for step in (('key', (keysym(char), 1)), ('key', (keysym(char), 0)))]
        return None

    def named(self, seen, width, height):
        """The (image name, zone or None) that `seen` gives, or None when it is malformed."""
        if not isinstance(seen, dict) or set(seen) not in ({'image'}, {'image', 'zone'}):
            return None
        name, zone = seen['image'], None
        if not isinstance(name, str) or not IMAGE_NAME.fullmatch(name):
            return None
        if 'zone' in seen:
            sides = seen['zone']
            if not isinstance(sides, dict) or set(sides) != {'x', 'y', 'width', 'height'}:
                return None
            x, y, across, down = (sides[side] for side in ('x', 'y', 'width', 'height'))
            if not (whole(x, 0, width - 1) and whole(y, 0, height - 1) and whole(across, 1, width - x) and whole(down, 1, height - y)):
                return None
            zone = (x, y, x + across, y + down)
        return name, zone

    def gesture(self, ident, gesture):
        uncovering, self.uncovering = self.uncovering, False
        if self.current is not None or not self.started:
            event('done', id=ident, outcome='refused', reason='busy' if self.current else 'no_frame')
            return
        size = self.capture.format[1:] if self.capture and self.capture.format else (0, 0)
        looks = isinstance(gesture, dict) and 'seen' in gesture
        named = self.named(gesture.pop('seen'), *size) if looks else None
        steps = self.steps(gesture, *size)
        if steps is None or (looks and named is None):
            self.end('protocol')
            return
        current = self.current = {'id': ident, 'steps': steps, 'next': 0}
        if not looks:
            GLib.idle_add(self.step)
            return
        name, zone = named
        found = self.images.find(name)
        if found is None:
            self.refuse('changed')
            return
        image, current['expires'] = found
        point = (gesture['x'], gesture['y']) if 'x' in gesture else None
        until = min(current['expires'], time.monotonic() + (UNCOVER_S if uncovering else BLINK_S))
        self.looker = threading.Thread(target=self.look, args=(current, image, point, zone, until), daemon=True)
        self.looker.start()

    def refuse(self, reason):
        """Nothing of the current gesture left, and nothing will."""
        ident, self.current = self.current['id'], None
        event('done', id=ident, outcome='refused', reason=reason)

    # -- the comparison (its own thread: the loop keeps hearing the stops)

    def look(self, current, image, point, zone, until):
        made = None
        try:
            made = self.unchanged(current, image, point, zone, until)
        finally:
            GLib.idle_add(self.looked, current, made)

    def unchanged(self, current, image, point, zone, until):
        """
        When the image that shows the place of this gesture unchanged was made, after the gesture was asked, or None at `until`.
        A text cursor that blinks, or EzraBot's widget that shrinks back, makes the place differ for a while only.
        """
        place = Place(image, image.width / self.logical[0], point, zone, lambda: not self.ended and self.current is current)
        made = self.renewed()
        # A video always has a newer frame: only the clock ends the comparisons.
        while made and time.monotonic() < until:
            snapshot = self.capture.snapshot(place.box[1], place.box[3])
            if snapshot and not place.changed(snapshot):
                return snapshot[6] if time.monotonic() < until else None
            made = self.capture.newer(made, until)
        return None

    def renewed(self):
        """When a new image was made, after it was asked, or None when it is late or left the pointer unwatched for longer than UNWATCHED_S."""
        asked = self.capture.renew()
        made = self.capture.newer(asked, asked + RENEW_S)
        return made if made and made - asked <= UNWATCHED_S else None

    def looked(self, current, made):
        """Back on the loop. EzraBot checks its right to act once more: the gesture leaves on its "go"."""
        if self.ended or self.current is not current:
            return False
        if made is None:
            self.refuse('changed')
            return False
        current['until'] = min(made + FRESH_S, current['expires'])
        event('ready', id=current['id'])
        GLib.timeout_add(max(0, round((current['until'] - time.monotonic()) * 1000)), self.unanswered, current)
        return False

    def unanswered(self, current):
        if self.current is current and 'until' in current:
            self.refuse('changed')
        return False

    def answered(self, ident, go):
        """The first input leaves in this same call. An answer that comes after the refusal of its gesture changes nothing."""
        current = self.current
        if current is None or current['id'] != ident or 'until' not in current:
            return
        until = current.pop('until')
        if not go:
            self.refuse('stopped')
        elif time.monotonic() > until:
            self.refuse('changed')
        elif self.step():
            GLib.idle_add(self.step)

    def notify(self, method, signature, args):
        self.bus.call_sync(DESKTOP, DESKTOP_PATH, REMOTE, method, GLib.Variant(signature, (self.session, {}, *args)), None,
                           Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, None)

    def step(self):
        current = self.current
        if self.ended or current is None:
            return False
        if self.hand:
            self.end('human')
            return False
        kind, args = current['steps'][current['next']]
        try:
            if kind == 'move':
                self.sending_pointer(args)
                self.notify('NotifyPointerMotionAbsolute', '(oa{sv}udd)', (self.node, float(args[0]), float(args[1])))
            elif kind == 'button':
                self.press(('button', args[0]), args[1], 'NotifyPointerButton')
            elif kind == 'axis':
                self.notify('NotifyPointerAxisDiscrete', '(oa{sv}ui)', args)
            else:
                self.press(('key', args[0]), args[1], 'NotifyKeyboardKeysym')
        except GLib.Error:
            current['next'] += 1
            # GNOME's own stop may have closed the session during this call: its Closed signal, already queued, names the cause.
            context = GLib.MainContext.default()
            while not self.ended and context.pending():
                context.iteration(False)
            self.end('portal-error')
            return False
        current['next'] += 1
        if current['next'] == len(current['steps']):
            self.current = None
            event('done', id=current['id'], outcome='done', reason='sent')
            return False
        return True

    def press(self, held, state, method):
        """A press counts as held before its call: a call that fails may still have reached GNOME. A release counts once sent."""
        if state:
            self.pressed.append(held)
        self.notify(method, '(oa{sv}iu)', (held[1], state))
        if not state and held in self.pressed:
            self.pressed.remove(held)

    def release_all(self):
        """Lets go of every key and button this helper pressed, last pressed first. Nothing else is sent."""
        while self.pressed and self.session:
            kind, code = self.pressed.pop()
            try:
                if kind == 'button':
                    self.notify('NotifyPointerButton', '(oa{sv}iu)', (code, 0))
                else:
                    self.notify('NotifyKeyboardKeysym', '(oa{sv}iu)', (code, 0))
            except GLib.Error:
                continue

    def end(self, reason):
        if self.ended:
            return False
        self.ended = True
        # Whatever fails on the way, the portal sessions close and the helper exits.
        try:
            self.release_all()
            current, self.current = self.current, None
            if current is not None:
                event('done', id=current['id'], outcome='cut' if current['next'] else 'refused',
                      reason=reason if reason in PERSON_ENDS else 'stopped')
            self.images.clear()
            if self.capture is not None:
                self.capture.wake()
                if self.looker is not None:
                    self.looker.join()
                self.capture.close()
        finally:
            for path, interface in [*((path, REQUEST) for path in self.requests), (self.session, SESSION), (self.shortcut_session, SESSION)]:
                if path is None:
                    continue
                try:
                    self.bus.call_sync(DESKTOP, path, interface, 'Close', None, None, Gio.DBusCallFlags.NONE, 1000, None)
                except GLib.Error:
                    pass
            event('ended', reason=reason)
            self.loop.quit()
        return False


def unavailable():
    desktops = os.environ.get('XDG_CURRENT_DESKTOP', '').split(':')
    if os.environ.get('XDG_SESSION_TYPE') != 'wayland' or 'GNOME' not in desktops:
        return 'not-gnome-wayland'
    return None


def main():
    global on_output_lost
    if PW is None:
        event('ended', reason='missing-dependency')
        return
    reason = unavailable()
    if reason:
        event('ended', reason=reason)
        return
    bind_pipewire()
    loop = GLib.MainLoop()
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    except GLib.Error:
        event('ended', reason='missing-portal')
        return
    pilot = Pilot(bus, loop)
    pilot.register()
    reason = pilot.refusal()
    if reason:
        event('ended', reason=reason)
        return
    on_output_lost = lambda: GLib.idle_add(pilot.end, 'stopped')
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        GLib.unix_signal_add(GLib.PRIORITY_HIGH, signum, lambda: pilot.end('stopped'))
    os.set_blocking(sys.stdin.fileno(), False)
    GLib.io_add_watch(sys.stdin.fileno(), GLib.PRIORITY_HIGH, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, pilot.readable)
    pilot.begin()
    if not pilot.ended:
        loop.run()


if __name__ == '__main__':
    main()
