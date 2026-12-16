import importlib.util
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('helper', Path(__file__).resolve().parents[1] / 'helper/window-share.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
Gst, GLib, Image = helper.Gst, helper.GLib, helper.Image
Gst.init(None)

CLEAR = (0, 0, 0, 0)


def canvas(width, height, fill=CLEAR):
    return Image.new('RGBA', (width, height), fill)


def decoded_jpeg(image):
    jpeg = helper.visible_jpeg(image.tobytes(), *image.size)
    return Image.open(io.BytesIO(jpeg)).convert('RGB')


def near(pixel, expected, tolerance=6):
    return all(abs(a - b) <= tolerance for a, b in zip(pixel, expected))


class Trim(unittest.TestCase):
    def test_transparent_margin_is_cut_to_the_window(self):
        image = canvas(1280, 800)
        image.paste((7, 105, 80, 255), (14, 12, 480, 294))
        out = decoded_jpeg(image)
        self.assertEqual(out.size, (466, 282))
        self.assertTrue(near(out.getpixel((233, 141)), (7, 105, 80)))

    def test_opaque_black_and_black_borders_stay(self):
        image = canvas(200, 120)
        image.paste((0, 0, 0, 255), (20, 10, 180, 110))
        image.paste((250, 250, 250, 255), (40, 30, 160, 90))
        out = decoded_jpeg(image)
        self.assertEqual(out.size, (160, 100), 'a black border is part of the window, not margin')
        self.assertTrue(near(out.getpixel((5, 5)), (0, 0, 0)))
        self.assertTrue(near(out.getpixel((80, 50)), (250, 250, 250)))

    def test_an_opaque_black_window_is_shown_whole(self):
        out = decoded_jpeg(canvas(64, 48, (0, 0, 0, 255)))
        self.assertEqual(out.size, (64, 48))
        self.assertTrue(near(out.getpixel((32, 24)), (0, 0, 0)))

    def test_invisible_pixels_never_show_their_colour(self):
        image = canvas(96, 64)
        image.paste((7, 105, 80, 255), (0, 0, 32, 64))
        image.paste((255, 0, 0, 0), (32, 0, 64, 64))
        image.paste((255, 0, 0, 128), (64, 0, 96, 32))
        image.paste((0, 0, 0, 128), (64, 32, 96, 64))
        out = decoded_jpeg(image)
        self.assertEqual(out.size, (96, 64))
        self.assertTrue(near(out.getpixel((48, 32)), helper.MATTE), out.getpixel((48, 32)))
        half = tuple(round(m * 127 / 255) for m in helper.MATTE)
        self.assertTrue(near(out.getpixel((80, 48)), half), out.getpixel((80, 48)))
        red = out.getpixel((80, 16))
        self.assertTrue(near(red, (128 + half[0], half[1], half[2]), 8), red)

    def test_a_fully_transparent_image_shows_nothing(self):
        self.assertIsNone(helper.visible_jpeg(canvas(32, 32, (255, 0, 0, 0)).tobytes(), 32, 32))

    def test_each_size_is_read_with_its_own_dimensions(self):
        for width, height in ((640, 400), (1024, 640), (300, 700)):
            image = canvas(width, height)
            image.paste((200, 200, 200, 255), (10, 10, width - 10, height - 10))
            self.assertEqual(decoded_jpeg(image).size, (width - 20, height - 20))

    def test_a_size_that_does_not_match_is_refused(self):
        with self.assertRaises(ValueError):
            helper.visible_jpeg(bytes(4 * 4 * 4 + 4), 4, 4)
        with self.assertRaises(ValueError):
            helper.visible_jpeg(bytes(0), 0, 0)


class WindowStream(unittest.TestCase):
    def setUp(self):
        self.bus = Mock()
        self.bus.get_unique_name.return_value = ':1.1'
        self.share = helper.Share(self.bus, GLib.MainLoop())

    def stream(self, width, height):
        pipeline = Gst.parse_launch(
            f'appsrc name=source is-live=true format=time caps=video/x-raw,format=RGBA,width={width},height={height},framerate=0/1 '
            f'! {helper.FRAME_QUEUE} ! appsink name=sink emit-signals=true sync=false')
        self.share.pipeline = pipeline
        pipeline.get_by_name('sink').connect('new-sample', self.share.sample)
        return pipeline, pipeline.get_by_name('source')

    def test_deadline_precedes_pipewire(self):
        order = []
        self.bus.call_with_unix_fd_list.side_effect = lambda *_: order.append('open')
        self.share.session = '/session'
        with patch.object(helper, 'event', order.append):
            self.share.chosen({'streams': [(1, {'source_type': 2})]})
        self.assertEqual(order, ['started', 'open'])

    def test_transparent_frame_clears_previous_image_even_if_the_stream_goes_quiet(self):
        with patch.object(helper, 'send') as send, patch.object(helper, 'event') as event:
            for colour in ((0, 0, 0, 255), CLEAR):
                self.share.flush_frame(helper.visible_jpeg(canvas(8, 8, colour).tobytes(), 8, 8))
            send.assert_called_once()
            self.assertEqual(send.call_args.args[0], helper.FRAME)
            event.assert_called_once_with('empty')

    def test_burst_then_silence(self):
        frames = []
        pipeline, source = self.stream(8, 8)
        burst = iter(range(12))

        def push():
            index = next(burst)
            source.emit('push-buffer', Gst.Buffer.new_wrapped(bytes([index * 20, index * 20, index * 20, 255] * 64)))
            return index < 11

        def record(kind, data):
            if kind == helper.FRAME:
                frames.append((GLib.get_monotonic_time(), Image.open(io.BytesIO(data)).convert('L').getpixel((4, 4))))

        with patch.object(helper, 'send', record):
            pipeline.set_state(Gst.State.PLAYING)
            GLib.timeout_add(40, push)
            GLib.timeout_add(1400, self.share.end, 'stopped')
            self.share.loop.run()
        self.assertGreaterEqual(len(frames), 2)
        self.assertLessEqual(abs(frames[-1][1] - 220), 4, frames)
        for earlier, later in zip(frames, frames[1:]):
            self.assertGreaterEqual(later[0] - earlier[0], 249_000, frames)

    def test_a_buffer_of_the_wrong_size_ends_the_sharing(self):
        ended = []
        pipeline, source = self.stream(8, 8)
        with patch.object(helper, 'send', lambda *_: None), patch.object(helper, 'event', lambda name, **fields: ended.append(fields)):
            pipeline.set_state(Gst.State.PLAYING)
            GLib.timeout_add(40, lambda: source.emit('push-buffer', Gst.Buffer.new_wrapped(bytes(8 * 8 * 4 - 4))) and False)
            GLib.timeout_add(2000, self.share.end, 'timeout')
            self.share.loop.run()
        self.assertEqual(ended, [{'reason': 'stream-ended'}])


if __name__ == '__main__':
    unittest.main()
