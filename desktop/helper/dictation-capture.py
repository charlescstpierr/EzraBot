#!/usr/bin/python3 -I
"""Opens the microphone for the widget's dictation, only when EzraBot asks, and gives its sound to EzraBot.

The Electron main process starts this helper while the person's consent is on and the desktop mode is open. Starting
it opens nothing: the microphone opens on {"op": "open"}, sent only when the person chose « Dicter », and closes on
{"op": "close"}. Commands come on standard input, one JSON object per line: open, mark, close, stop. The end of standard
input, SIGTERM, the death of EzraBot or anything malformed stops the helper, and the microphone with it. SIGTERM and
SIGINT end the process at once, without a last event: a signal never waits for a write or a lock.

Standard output is a stream of messages framed as a 4-byte big-endian length, a kind byte, then the payload:

  J  a JSON event:
       {"event": "idle"}                     ready, microphone closed
       {"event": "opened"}                   the microphone is open: the widget shows « Écoute… »
       {"event": "mark"}                     answers {"op": "mark"} while open: every block captured before the command
                                             is before it here, even one the source gives late
       {"event": "closed", "blocks": n}      the microphone is closed; n blocks were sent, none comes after
       {"event": "lost"}                     the microphone went away while open; "closed" follows
       {"event": "refused"}                  the microphone could not open; nothing was captured
       {"event": "ended", "reason"}          the last event, unless a signal ended the helper
  P  one block of sound: 20 ms, 320 samples of 16 kHz mono signed 16-bit little-endian

Messages wait in one queue, written by its own thread: a slow EzraBot never holds the capture, and a mark keeps its place
among the blocks. If EzraBot reads nothing for QUEUE_MAX messages, the helper ends, and the microphone with it.

Capture runs in GStreamer, in this process: pipewiresrc, then conversion to 16 kHz mono. Closing sets the pipeline to
NULL, which waits for its streaming thread: once "closed" is written, no sample can follow. Nothing is written to disk.

--test-source FILE replaces the microphone with a file of raw sound, read at the pace of real time. Only the tests and
the development build pass it; the packaged application never does. A missing file is a refused microphone, an empty
file a microphone that sends nothing, and the end of the file a microphone that went away.
"""
import collections
import ctypes
import json
import math
import os
import queue
import signal
import struct
import sys
import threading
import time

EVENT = ord('J')
PCM = ord('P')
RATE = 16000
BLOCK_SAMPLES = 320
BLOCK_BYTES = BLOCK_SAMPLES * 2
BLOCK_S = BLOCK_SAMPLES / RATE
MAX_LINE = 1024
# The blocks whose pace says how late the source is: ten seconds.
PACE_BLOCKS = 500
PR_SET_PDEATHSIG = 1
OUT = sys.stdout.buffer
# Ten seconds of sound.
QUEUE_MAX = 500
QUEUE = queue.Queue(QUEUE_MAX)


def send(kind, payload):
    try:
        QUEUE.put_nowait(struct.pack('>IB', len(payload), kind) + payload)
    except queue.Full:
        # EzraBot no longer reads: nothing may keep the microphone open.
        os._exit(0)


def write_messages():
    while True:
        message = QUEUE.get()
        try:
            OUT.write(message)
            OUT.flush()
        except (OSError, ValueError):
            os._exit(0)
        QUEUE.task_done()


def event(name, **fields):
    send(EVENT, json.dumps({'event': name, **fields}).encode())


class Blocks:
    """Cuts any run of bytes into exact 20 ms blocks, and sends them while the capture is open."""

    def __init__(self):
        self.lock = threading.Lock()
        self.open = False
        self.rest = b''
        self.count = 0
        # For each arrival of the last PACE_BLOCKS, the block count and when the capture would have begun if that arrival had
        # no delay. The earliest is the truest. The first entry is when the source was asked to open.
        self.begun = collections.deque()
        # The block counts at which the marks are sent, in order.
        self.marks = collections.deque()

    def start(self, asked_at):
        with self.lock:
            self.open, self.rest, self.count = True, b'', 0
            self.begun = collections.deque([(0, asked_at)])
            self.marks.clear()

    def feed(self, data):
        with self.lock:
            if not self.open:
                return
            data = self.rest + data
            whole = len(data) - len(data) % BLOCK_BYTES
            for at in range(0, whole, BLOCK_BYTES):
                send(PCM, data[at:at + BLOCK_BYTES])
                self.count += 1
                self.send_marks()
            self.rest = data[whole:]
            self.begun.append((self.count, time.monotonic() - (self.count + len(self.rest) / BLOCK_BYTES) * BLOCK_S))
            while self.begun[0][0] < self.count - PACE_BLOCKS:
                self.begun.popleft()

    def mark(self):
        """After a freeze or under load, sound captured before now is still on its way: the clock says how many blocks.

        If the source lost sound or was slow to open, the mark comes late and the start of a dictation is lost, never the reverse."""
        with self.lock:
            if self.open:
                begun = min(at for _, at in self.begun)
                self.marks.append(math.ceil((time.monotonic() - begun) / BLOCK_S))
                self.send_marks()

    def send_marks(self):
        while self.marks and self.marks[0] <= self.count:
            self.marks.popleft()
            event('mark')

    def stop(self):
        """After this returns, feed sends nothing more."""
        with self.lock:
            self.open = False
            return self.count


class FileSource:
    """The test microphone: a file of raw 16 kHz mono sound, sent in 20 ms blocks at the pace of real time."""

    def __init__(self, path, blocks, lost):
        self.path, self.blocks, self.lost = path, blocks, lost
        self.running = threading.Event()
        self.thread = None

    def open(self):
        try:
            data = open(self.path, 'rb').read()
        except OSError:
            return False
        self.running.set()
        self.thread = threading.Thread(target=self.run, args=(data,), daemon=True)
        self.thread.start()
        return True

    def run(self, data):
        if not data:
            self.running.wait(3600)
            return
        start = time.monotonic()
        for index, at in enumerate(range(0, len(data) - BLOCK_BYTES + 1, BLOCK_BYTES)):
            delay = start + (index + 1) * BLOCK_S - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            if not self.running.is_set():
                return
            self.blocks.feed(data[at:at + BLOCK_BYTES])
        if self.running.is_set():
            self.lost()

    def close(self):
        self.running.clear()
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(1)


class MicSource:
    """The default PipeWire source through GStreamer, converted to 16 kHz mono int16."""

    PIPELINE = ('pipewiresrc name=mic do-timestamp=true ! audioconvert ! audioresample ! '
                f'audio/x-raw,format=S16LE,rate={RATE},channels=1,layout=interleaved ! '
                'appsink name=sink emit-signals=true sync=false max-buffers=64 drop=false')

    def __init__(self, gst, blocks, lost):
        self.Gst, self.blocks, self.lost = gst, blocks, lost
        self.pipeline = None
        self.watching = threading.Event()

    def open(self):
        Gst = self.Gst
        try:
            pipeline = Gst.parse_launch(self.PIPELINE)
        except Exception:
            return False
        pipeline.get_by_name('sink').connect('new-sample', self.sample)
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            pipeline.set_state(Gst.State.NULL)
            return False
        self.pipeline = pipeline
        self.watching.set()
        threading.Thread(target=self.watch, args=(pipeline,), daemon=True).start()
        return True

    def sample(self, sink):
        Gst = self.Gst
        sample = sink.emit('pull-sample')
        if sample:
            buffer = sample.get_buffer()
            ok, info = buffer.map(Gst.MapFlags.READ)
            if ok:
                try:
                    self.blocks.feed(bytes(info.data))
                finally:
                    buffer.unmap(info)
        return Gst.FlowReturn.OK

    def watch(self, pipeline):
        """An error or the end of the stream while open: the microphone went away (unplugged, refused, stopped)."""
        Gst = self.Gst
        bus = pipeline.get_bus()
        while self.watching.is_set():
            message = bus.timed_pop_filtered(100 * Gst.MSECOND, Gst.MessageType.ERROR | Gst.MessageType.EOS)
            if message and self.watching.is_set():
                self.lost()
                return

    def close(self):
        self.watching.clear()
        if self.pipeline is not None:
            self.pipeline.set_state(self.Gst.State.NULL)
            self.pipeline = None


class Capture:
    def __init__(self, make_source):
        self.blocks = Blocks()
        self.source = make_source(self.blocks, self.went_away)
        self.state = 'idle'
        self.lock = threading.RLock()

    def open(self):
        with self.lock:
            if self.state != 'idle':
                return
            asked_at = time.monotonic()
            if not self.source.open():
                event('refused')
                return
            # pipewiresrc may give a buffer while set_state(PLAYING) returns: blocks flow only after "opened" is written,
            # and a sample given before that is dropped.
            self.state = 'open'
            event('opened')
            self.blocks.start(asked_at)

    def close(self):
        with self.lock:
            if self.state != 'open':
                return
            self.state = 'idle'
            count = self.blocks.stop()
            self.source.close()
            event('closed', blocks=count)

    def went_away(self):
        with self.lock:
            if self.state != 'open':
                return
            event('lost')
            self.close()


def watch_parent():
    """The kernel kills this helper when EzraBot dies, even by SIGKILL, whatever the helper is waiting for."""
    try:
        ctypes.CDLL('libc.so.6', use_errno=True).prctl(PR_SET_PDEATHSIG, signal.SIGKILL)
    except OSError:
        pass
    if os.getppid() == 1:
        os._exit(0)


def source_factory(argv):
    if len(argv) == 3 and argv[1] == '--test-source':
        path = argv[2]
        return lambda blocks, lost: FileSource(path, blocks, lost)
    if len(argv) != 1:
        return None
    try:
        import gi
        gi.require_version('Gst', '1.0')
        from gi.repository import Gst
        Gst.init(None)
    except (ImportError, ValueError):
        return 'missing-dependency'
    if not Gst.ElementFactory.find('pipewiresrc'):
        return 'missing-dependency'
    return lambda blocks, lost: MicSource(Gst, blocks, lost)


def main():
    watch_parent()
    threading.Thread(target=write_messages, daemon=True).start()
    factory = source_factory(sys.argv)
    if not callable(factory):
        event('ended', reason=factory or 'protocol')
        QUEUE.join()
        return
    capture = Capture(factory)

    def finish():
        capture.close()
        event('ended', reason='stopped')
        QUEUE.join()
        os._exit(0)

    def signalled(*_):
        # The handler runs on the main thread, which may hold a lock, or wait for the last messages to be read: it writes
        # nothing and takes no lock. The end of the process closes the microphone.
        os._exit(0)

    signal.signal(signal.SIGTERM, signalled)
    signal.signal(signal.SIGINT, signalled)
    event('idle')
    for raw in sys.stdin.buffer:
        if len(raw) > MAX_LINE:
            break
        try:
            op = json.loads(raw).get('op')
        except (ValueError, AttributeError):
            break
        if op == 'open':
            capture.open()
        elif op == 'mark':
            capture.blocks.mark()
        elif op == 'close':
            capture.close()
        else:
            break
    finish()


if __name__ == '__main__':
    main()
