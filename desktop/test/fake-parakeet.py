"""A scripted stand-in for Baruch's baruch-parakeet, for the desktop tests only. It speaks the same protocol:

  helper -> parent  R once loaded
  parent -> helper  4-byte little-endian length, then 16 kHz mono int16 PCM
  helper -> parent  4-byte little-endian length, then UTF-8 text

argv: model directory, threads, parent pid. It recognizes the test sound of dictation-audio.ts: each word is a tone,
word number n at 300 + 100 n Hz, in 20 ms blocks. A quiet block or a change of tone ends a word. The file
`fake-mode.json` in the model directory changes its behaviour: readyMs, answerMs, dieAfter (requests), neverReady.
"""
import json
import math
import os
import struct
import sys
import threading
import time

WORDS = [
    'bonjour', 'je', 'voudrais', 'un', 'rendez-vous', 'avec', 'Maëlle', 'demain', 'euh', 'à', 'dix', 'heures',
    'merci', 'oui', 'le', 'rapport', 'est', 'prêt', 'Pixel', 'note', 'ceci',
]
BLOCK = 320


def words_of(pcm):
    samples = struct.unpack(f'<{len(pcm) // 2}h', pcm[:len(pcm) // 2 * 2])
    found, last = [], None
    for start in range(0, len(samples) - BLOCK + 1, BLOCK):
        block = samples[start:start + BLOCK]
        rms = math.sqrt(sum(x * x for x in block) / BLOCK)
        if rms < 1500:
            last = None
            continue
        crossings, sign = 0, 0
        for x in block:
            if abs(x) < rms * 0.3:
                continue
            now = 1 if x > 0 else -1
            if sign and now != sign:
                crossings += 1
            sign = now
        index = round((crossings * 25 - 300) / 100)
        if 0 <= index < len(WORDS) and index != last:
            found.append(WORDS[index])
        last = index
    return ' '.join(found)


def watch_parent(pid):
    while True:
        try:
            os.kill(pid, 0)
        except OSError:
            os._exit(0)
        time.sleep(0.2)


def read_exact(stream, count):
    data = b''
    while len(data) < count:
        part = stream.read(count - len(data))
        if not part:
            sys.exit(0)
        data += part
    return data


def main():
    model, _threads, parent = sys.argv[1], sys.argv[2], int(sys.argv[3])
    try:
        with open(os.path.join(model, 'fake-mode.json')) as file:
            mode = json.load(file)
    except OSError:
        mode = {}
    threading.Thread(target=watch_parent, args=(parent,), daemon=True).start()
    if mode.get('neverReady'):
        time.sleep(3600)
    time.sleep(mode.get('readyMs', 0) / 1000)
    out, inp = sys.stdout.buffer, sys.stdin.buffer
    out.write(b'R')
    out.flush()
    served = 0
    while True:
        length, = struct.unpack('<I', read_exact(inp, 4))
        pcm = read_exact(inp, length)
        if served == mode.get('dieAfter', -1):
            os._exit(3)
        served += 1
        time.sleep(mode.get('answerMs', 0) / 1000)
        text = words_of(pcm).encode()
        out.write(struct.pack('<I', len(text)) + text)
        out.flush()


if __name__ == '__main__':
    main()
