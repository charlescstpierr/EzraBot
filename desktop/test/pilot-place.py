#!/usr/bin/python3 -I
"""Measures helper/desktop-pilot.py's comparison on fictitious screens, for pilot-place.test.ts and docs/desktop.md.

  python3 -I pilot-place.py                 one JSON line per case: what changed, and whether the gesture would leave
  python3 -I pilot-place.py time [runs]     milliseconds the comparison takes, per screen size and kind of place
  python3 -I pilot-place.py stop [runs]     milliseconds a stop waits during the comparison of a whole 4K screen
  python3 -I pilot-place.py limits          what a gesture answers, and when, once its time or the time of its image is over
  python3 -I pilot-place.py frames          the size of the image the Bot sees, and of the one its place is compared with

Each case draws one screen twice, before and after something happens, at the scales 1, 1.5 and 2 of GNOME.
"""
import ctypes
import functools
import importlib.util
import io
import json
import os
import sys
import threading
import time

from PIL import Image, ImageChops, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.realpath(__file__))
# No __pycache__ in the source tree.
sys.dont_write_bytecode = True
# The compiled tests run from dist/test, this file from test.
spec = importlib.util.spec_from_file_location('pilot', os.path.join(HERE, '..', 'helper', 'desktop-pilot.py'))
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)

ROWS = ['Facture 1 - Boulangerie fictive', 'Facture 2 - Boulangerie fictive', 'Facture 3 - Garage inventé', 'Notes de réunion', 'Budget de décembre']
FILES, FORM = (120, 90), (1000, 420)
# Where the gestures aim, in logical pixels of the first screen.
SEND, FIELD, ROW, BLANK = (FORM[0] + 420, FORM[1] + 342), (FORM[0] + 200, FORM[1] + 94), (FILES[0] + 220, FILES[1] + 110), (FILES[0] + 400, FILES[1] + 480)
FORM_ZONE = (*FORM, FORM[0] + 500, FORM[1] + 380)


class Screen:
    """A desk of 1920 x 1080 logical pixels: a top bar, a file window and a message window with a field and a button."""

    def __init__(self, scale, **state):
        self.scale = scale
        self.state = {'files': FILES, 'form': FORM, 'rows': ROWS, 'button': 'Envoyer', 'look': 'on', 'clock': '14:07', 'caret': True, 'cover': None, 'spin': None,
                      'text': 'Bonjour Léa', 'focus': True, 'small': None, **state}
        self.image = Image.new('RGB', (round(1920 * scale), round(1080 * scale)), '#2b4a6f')
        self.pen = ImageDraw.Draw(self.image)
        self.draw()

    def box(self, x, y, width, height, fill, radius=0, outline=None):
        s = self.scale
        self.pen.rounded_rectangle((round(x * s), round(y * s), round((x + width) * s) - 1, round((y + height) * s) - 1), radius * s, fill, outline)

    def write(self, x, y, text, fill='#2e3436', size=14, anchor='lm'):
        self.pen.text((x * self.scale, y * self.scale), text, fill, ImageFont.load_default(size * self.scale), anchor)

    def window(self, x, y, width, height, title, focus):
        self.box(x, y, width, height, '#fafafa', 12, '#c0bfbc')
        self.write(x + width / 2, y + 23, title, '#2e3436' if focus else '#9a9996', 15, 'mm')
        self.pen.line([x * self.scale, (y + 46) * self.scale, (x + width - 1) * self.scale, (y + 46) * self.scale], '#d5d5d5')

    def draw(self):
        state = self.state
        self.box(0, 0, 1920, 32, '#131313')
        self.write(960, 16, f'21 déc. {state["clock"]}', '#f2f2f2', 14, 'mm')
        if state['files']:
            x, y = state['files']
            self.window(x, y, 760, 640, 'Dossier fictif', not state['focus'])
            for n, row in enumerate(state['rows']):
                self.write(x + 24, y + 70 + n * 38, row)
        if state['form']:
            x, y = state['form']
            self.window(x, y, 500, 380, 'Nouveau message', state['focus'])
            self.write(x + 24, y + 66, 'Message', '#5e5c64', 12)
            self.box(x + 24, y + 78, 452, 34, '#ffffff', 6, '#c0bfbc')
            self.write(x + 34, y + 95, state['text'])
            if state['caret']:
                left = round((x + 130) * self.scale)
                self.pen.rectangle((left, (y + 84) * self.scale, left + round(1.5 * self.scale) - 1, (y + 106) * self.scale), '#1c1c1c')
            fill = {'on': '#3584e4', 'hover': '#3f8ae6', 'off': '#9ac2f2'}[state['look']]
            self.box(x + 360, y + 324, 120, 36, fill, 8)
            self.write(x + 420, y + 342, state['button'], '#ffffff' if state['look'] != 'off' else '#e4effc', 14, 'mm')
        if state['small']:
            self.write(SEND[0] - 60, SEND[1], *state['small'], 11, 'rm')
        if state['spin']:
            x, y, size, turn = state['spin']
            s = self.scale
            self.box(x, y, size, size, '#fafafa')
            self.pen.arc((x * s, y * s, (x + size) * s, (y + size) * s), turn, turn + 270, '#3584e4', round(3 * s))
        if state['cover']:
            x, y, width, height, kind = state['cover']
            self.box(x, y, width, height, '#fafafa', 12, '#c0bfbc')
            if kind == 'text':
                self.write(x + 20, y + 30, 'Mise à jour disponible. Installer maintenant ?')


def moved(place, dx, dy):
    return place[0] + dx, place[1] + dy


def small(text, ink):
    return {'small': (text, ink)}


def spin(turn, size, where=(SEND[0] - 150, SEND[1] - 60)):
    return {'spin': (*where, size, turn)}


STAY, GO = False, True
SEND_AT, FIELD_AT, ROW_AT, BLANK_AT = ((point, None) for point in (SEND, FIELD, ROW, BLANK))
ZONE, WHOLE, SEND_AND_ZONE = (None, FORM_ZONE), (None, None), (SEND, FORM_ZONE)
SWAPPED = [ROWS[1], ROWS[0], *ROWS[2:]]
# (name, where the gesture looks, the first screen, the second one, whether the gesture leaves)
CASES = [
    ('rien ne change', SEND_AT, {}, {}, GO),
    ('curseur clignotant, clic dans le champ', FIELD_AT, {}, {'caret': False}, STAY),
    ('curseur clignotant, clic sur le bouton', SEND_AT, {}, {'caret': False}, GO),
    ('curseur clignotant, clavier et zone', ZONE, {}, {'caret': False}, STAY),
    ('curseur clignotant, clavier et écran', WHOLE, {}, {'caret': False}, GO),
    ('bouton survolé par le pointeur', SEND_AT, {'look': 'hover'}, {}, STAY),
    ('bouton survolé, clavier et zone', ZONE, {'look': 'hover'}, {}, STAY),
    ('bouton survolé, clavier et écran', WHOLE, {'look': 'hover'}, {}, GO),
    ('animation de 16 px au-dessus', SEND_AT, spin(0, 16), spin(180, 16), GO),
    ('animation de 24 px au-dessus', SEND_AT, spin(0, 24), spin(180, 24), GO),
    ('animation de 24 px, clavier et écran', WHOLE, spin(0, 24), spin(180, 24), GO),
    ('minute de l’horloge, clavier et écran', WHOLE, {}, {'clock': '14:08', 'caret': False}, GO),
    ('minute de l’horloge, endroit vide', BLANK_AT, {}, {'clock': '14:08'}, GO),
    *[(f'fenêtre déplacée de {dx},{dy} px, {name}', at, {}, {key: moved(origin, dx, dy)}, STAY)
      for name, at, key, origin in (('bouton', SEND_AT, 'form', FORM), ('champ', FIELD_AT, 'form', FORM), ('ligne', ROW_AT, 'files', FILES), ('endroit vide', BLANK_AT, 'files', FILES),
                                    ('clavier et zone', ZONE, 'form', FORM), ('clavier et écran', WHOLE, 'form', FORM))
      for dx, dy in ((1, 0), (0, 1), (2, 0), (0, 2), (3, 0), (0, 3), (5, 5), (40, 0), (300, 0))],
    *[(f'fenêtre fermée, {name}', at, {}, {key: None}, STAY)
      for name, at, key in (('bouton', SEND_AT, 'form'), ('ligne', ROW_AT, 'files'), ('endroit vide', BLANK_AT, 'files'), ('clavier et zone', ZONE, 'form'), ('clavier et écran', WHOLE, 'form'))],
    *[(f'recouverte par une fenêtre {label}, {name}', at, {}, {'cover': (point[0] - 200, point[1] - 60, 400, 130, kind)}, STAY)
      for name, at, point in (('bouton', SEND_AT, SEND), ('ligne', ROW_AT, ROW), ('endroit vide', BLANK_AT, BLANK), ('clavier et zone', ZONE, SEND), ('clavier et écran', WHOLE, SEND))
      for label, kind in (('avec du texte', 'text'), ('vide', 'blank'))],
    ('texte du bouton : Supprimer', SEND_AT, {}, {'button': 'Supprimer'}, STAY),
    ('texte du bouton : Envoyé', SEND_AT, {}, {'button': 'Envoyé'}, STAY),
    ('montant du bouton : un chiffre', SEND_AT, {'button': 'Payer 10 $'}, {'button': 'Payer 90 $'}, STAY),
    ('montant du bouton : un chiffre, clavier et zone', ZONE, {'button': 'Payer 10 $'}, {'button': 'Payer 90 $'}, STAY),
    *[(f'petit texte {label}, {before} puis {after}, {name}', at, small(before, ink), small(after, ink), STAY)
      for label, ink in (('noir', '#2e3436'), ('gris', '#9a9996'), ('très pâle', '#deddda'))
      for before, after in (('13 $', '18 $'), ('10.00 $', '10 00 $'), ('10.00 $', '10,00 $'), ('1 $', '7 $'))
      for name, at in (('bouton', SEND_AT), ('clavier et zone', ZONE))],
    ('un chiffre, clavier et écran sans zone', WHOLE, small('13 $', '#2e3436'), small('18 $', '#2e3436'), GO),
    ('bouton désactivé', SEND_AT, {}, {'look': 'off'}, STAY),
    ('bouton désactivé, clavier et zone', ZONE, {}, {'look': 'off'}, STAY),
    ('animation de 16 px sur le bouton', SEND_AT, spin(0, 16, (SEND[0] - 40, SEND[1] - 8)), spin(180, 16, (SEND[0] - 40, SEND[1] - 8)), STAY),
    ('deux lignes échangées', ROW_AT, {}, {'rows': SWAPPED}, STAY),
    ('texte du champ, clavier et zone', ZONE, {}, {'text': 'Bonjour Luc'}, STAY),
    ('texte du champ, clic sur le bouton et zone', SEND_AND_ZONE, {}, {'text': 'Bonjour Luc'}, STAY),
    ('curseur clignotant, clic sur le bouton et zone', SEND_AND_ZONE, {}, {'caret': False}, STAY),
    ('autre fenêtre active, clavier et écran', WHOLE, {}, {'focus': False}, STAY),
]


def place(image, scale, at):
    return pilot.Place(image, scale, *(sides and tuple(round(side * scale) for side in sides) for sides in at))


def snapshot(there, image):
    """The rows of this place, as `Capture.snapshot` gives them from the buffer of GNOME's stream."""
    rows = image.crop((0, there.box[1], image.size[0], there.box[3]))
    return 'BGRX', *image.size, image.size[0] * 4, rows.tobytes('raw', 'BGRX'), 0, 0


def measures(there, image):
    """What `changed` weighs: the largest difference of colour in the target, and the squares that change in the whole place."""
    difference = ImageChops.difference(there.image.crop(there.box), image.crop(there.box))
    most = max(high for _, high in difference.crop(there.target).getextrema()) if there.target else None
    parts = difference.point([255 * (level > pilot.CONTRAST) for level in range(256)] * 3).reduce(round(pilot.CELL * there.scale)).split()
    return most, sum(ImageChops.lighter(ImageChops.lighter(parts[0], parts[1]), parts[2]).histogram()[1:])


@functools.lru_cache(maxsize=4)
def drawn(scale, state):
    return Screen(scale, **json.loads(state)).image


def verdicts():
    for scale in (1, 1.5, 2):
        for name, at, before, after, leaves in CASES:
            there = place(drawn(scale, json.dumps(before)), scale, at)
            image = drawn(scale, json.dumps(after))
            size, squares = measures(there, image)
            box = [round(side / scale) for side in there.box]
            print(json.dumps({'case': name, 'scale': scale, 'expected': leaves, 'leaves': not there.changed(snapshot(there, image)),
                              'target': size, 'squares': squares, 'place': [box[2] - box[0], box[3] - box[1]]}, ensure_ascii=False))
    images = pilot.Images()
    name = images.keep(drawn(1, '{}'))
    for case, age, leaves in (('image récente', pilot.IMAGE_MAX_S, GO), ('image trop vieille', 0, STAY)):
        pilot.IMAGE_MAX_S = age
        print(json.dumps({'case': case, 'scale': 1, 'expected': leaves, 'leaves': images.find(name) is not None}, ensure_ascii=False))


class Fake:
    """GNOME and its stream for one gesture: a screen of 3840 x 2160 that did not change, and a stop that comes once the pilot read it."""

    def __init__(self, image):
        self.format, self.raw = (0, *image.size), image.tobytes('raw', 'BGRX')
        self.pilot = self.read_at = self.stopped_at = None

    def get_unique_name(self):
        return ':0.1'

    def renew(self):
        return time.monotonic()

    def newer(self, _than, _until):
        return None if self.stopped_at else time.monotonic()

    def snapshot(self, top, bottom):
        _, width, height = self.format
        self.read_at = time.perf_counter()
        pilot.GLib.idle_add(self.stop, priority=pilot.GLib.PRIORITY_HIGH)
        return 'BGRX', width, height, width * 4, self.raw[top * width * 4:bottom * width * 4], 0, time.monotonic()

    def stop(self):
        self.stopped_at = time.perf_counter()
        self.pilot.end('stopped')
        return False

    def wake(self):
        pass

    close = wake


def stops(runs):
    """How long a stop waits when it comes during the comparison of a whole 4K screen, and what the gesture answers."""
    image = drawn(2, '{}')
    delays, said = [], []
    pilot.event = lambda name, **fields: said.append((name, fields.get('outcome'), fields.get('reason')))
    for _ in range(runs):
        fake, loop = Fake(image), pilot.GLib.MainLoop()
        session = fake.pilot = pilot.Pilot(fake, loop)
        session.started, session.logical, session.capture = True, (3840, 2160), fake
        session.gesture(1, {'kind': 'keys', 'keys': ['enter'], 'seen': {'image': session.images.keep(image)}})
        loop.run()
        delays.append((fake.stopped_at - fake.read_at) * 1000)
    delays.sort()
    print(json.dumps({'runs': runs, 'p50': round(delays[runs // 2], 1), 'p95': round(delays[runs * 95 // 100], 1), 'max': round(delays[-1], 1),
                      'said': sorted(set(said))}))


class Video(Fake):
    """A screen that plays a video: there is always a newer frame. It looks like the image again after `differs` seconds."""

    def __init__(self, image, wait, differs):
        super().__init__(image)
        self.wait, self.same_at = wait, time.monotonic() + differs

    def newer(self, _than, _until):
        time.sleep(self.wait)
        return time.monotonic()

    def snapshot(self, top, bottom):
        _, width, height = self.format
        raw = self.raw if time.monotonic() >= self.same_at else bytes(len(self.raw))
        return 'BGRX', width, height, width * 4, raw[top * width * 4:bottom * width * 4], 0, time.monotonic()


class Slow(Video):
    """The new frame is made in time and comes after its limit, while the thread that compares sleeps past both."""

    def __init__(self, image, wait, differs):
        super().__init__(image, wait, differs)
        self.lock, self.closing, self.made, self.held_at = threading.Condition(), False, 0.0, 0.0

    def renew(self):
        asked = time.monotonic()
        self.made, self.held_at = asked + 0.02, asked + pilot.RENEW_S + 0.05
        return asked

    def newer(self, than, until):
        time.sleep(self.wait)
        return pilot.Capture.newer(self, than, until)


def limits():
    """
    One gesture on a video that shows the place again too late, one whose image gets too old while it is compared, and one
    whose new frame came too late: a hand may have come and gone before it.
    """
    image = drawn(1, '{}')
    for case, kind, wait, differs, age in (('vidéo', Video, 0.01, 2.2, 0), ('image périmée pendant la comparaison', Video, 0.09, 0, pilot.IMAGE_MAX_S - 0.05),
                                           ('image arrivée trop tard', Slow, pilot.RENEW_S + 0.1, 0, 0)):
        fake, loop, start = kind(image, wait, differs), pilot.GLib.MainLoop(), time.monotonic()
        session = fake.pilot = pilot.Pilot(fake, loop)
        sent = []
        session.notify = lambda method, *_: sent.append(method)

        def said(name, **fields):
            if name == 'ready':
                pilot.GLib.idle_add(session.answered, 1, True)
            elif name == 'done':
                print(json.dumps({'case': case, 'outcome': fields['outcome'], 'reason': fields['reason'], 'inputs': len(sent),
                                  'ms': round((time.monotonic() - start) * 1000)}, ensure_ascii=False))
                loop.quit()
        pilot.event = said
        session.started, session.logical, session.capture = True, image.size, fake
        name = session.images.keep(image)
        session.images.kept = [(name, time.monotonic() - age, image)]
        session.gesture(1, {'kind': 'keys', 'keys': ['enter'], 'seen': {'image': name}})
        loop.run()


def frames():
    """One frame asked per screen size, as the app asks it."""
    for size in ((800, 450), (1920, 1080), (2880, 1620), (3840, 2160), (2560, 1600), (3440, 1440), (1080, 1920)):
        fake, said = Fake(Image.new('RGB', size, '#2b4a6f')), {}
        session = pilot.Pilot(fake, None)
        session.started, session.capture = True, fake
        fake.snapshot = lambda fake=fake, size=size: ('BGRX', *size, size[0] * 4, fake.raw, 0, 0.0)
        pilot.event = lambda name, said=said, **fields: said.update(fields)
        pilot.send = lambda kind, payload, said=said: said.update(shown=Image.open(io.BytesIO(payload)).size)
        session.frame(1)
        print(json.dumps({'screen': size, 'event': [said['width'], said['height']], 'shown': said['shown'], 'compared': session.images.kept[-1][2].size}))


def times(runs):
    """
    What the pilot does for one gesture, besides its wait. `find`: the place in the image kept, before the wait. `look`: from the
    copy of the stream's buffer to the verdict, right before the gesture.
    """
    for scale in (1, 2):
        image = drawn(scale, '{}')
        raw = ctypes.create_string_buffer(image.tobytes('raw', 'BGRX'))
        for name, at in (('point', SEND_AT), ('point dans un endroit vide', BLANK_AT), ('zone', ZONE), ('écran', WHOLE)):
            taken = {'find': [], 'look': []}
            for _ in range(runs):
                start = time.perf_counter()
                there = place(image, scale, at)
                found = time.perf_counter()
                stride = image.size[0] * 4
                rows = ctypes.string_at(ctypes.addressof(raw) + there.box[1] * stride, (there.box[3] - there.box[1]) * stride)
                differs = there.changed(('BGRX', *image.size, stride, rows, 0, 0))
                taken['look'].append((time.perf_counter() - found) * 1000)
                taken['find'].append((found - start) * 1000)
                if differs:
                    sys.exit('the same screen must match')
            for part, all_ms in taken.items():
                all_ms.sort()
                print(json.dumps({'screen': list(image.size), 'place': name, 'part': part, 'runs': runs, 'p50': round(all_ms[runs // 2], 1),
                                  'p95': round(all_ms[runs * 95 // 100], 1), 'max': round(all_ms[-1], 1)}, ensure_ascii=False))


if __name__ == '__main__':
    if sys.argv[1:2] == ['time']:
        times(int(sys.argv[2]) if len(sys.argv) > 2 else 200)
    elif sys.argv[1:2] == ['stop']:
        stops(int(sys.argv[2]) if len(sys.argv) > 2 else 50)
    elif sys.argv[1:2] == ['limits']:
        limits()
    elif sys.argv[1:2] == ['frames']:
        frames()
    else:
        verdicts()
