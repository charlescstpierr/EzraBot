import importlib.util
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('helper', Path(__file__).resolve().parents[1] / 'helper/window-share.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
Gst, GLib = helper.Gst, helper.GLib
Gst.init(None)


class WindowStream(unittest.TestCase):
    def setUp(self):
        self.bus = Mock()
        self.bus.get_unique_name.return_value = ':1.1'
        self.share = helper.Share(self.bus, GLib.MainLoop())

    def test_deadline_precedes_pipewire(self):
        order = []
        self.bus.call_with_unix_fd_list.side_effect = lambda *_: order.append('open')
        self.share.session = '/session'
        with patch.object(helper, 'event', order.append):
            self.share.chosen({'streams': [(1, {'source_type': 2})]})
        self.assertEqual(order, ['started', 'open'])

    def test_burst_then_silence(self):
        frames = []
        pipeline = Gst.parse_launch(
            f"appsrc name=source is-live=true format=time ! {helper.FRAME_QUEUE} ! "
            "appsink name=sink emit-signals=true sync=false")
        self.share.pipeline = pipeline
        pipeline.get_by_name('sink').connect('new-sample', self.share.sample)
        source = pipeline.get_by_name('source')
        burst = iter(range(12))

        def push():
            index = next(burst)
            source.emit('push-buffer', Gst.Buffer.new_wrapped(bytes([index])))
            return index < 11

        def record(kind, data):
            if kind == helper.FRAME:
                frames.append((GLib.get_monotonic_time(), data[0]))

        with patch.object(helper, 'send', record):
            pipeline.set_state(Gst.State.PLAYING)
            GLib.timeout_add(40, push)
            GLib.timeout_add(1400, self.share.end, 'stopped')
            self.share.loop.run()
        self.assertGreaterEqual(len(frames), 2)
        self.assertEqual(frames[-1][1], 11, frames)
        for earlier, later in zip(frames, frames[1:]):
            self.assertGreaterEqual(later[0] - earlier[0], 249_000, frames)


if __name__ == '__main__':
    unittest.main()
