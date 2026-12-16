import { ipcRenderer } from 'electron';

// The preview page has no script and the preload exposes nothing to it. This isolated world draws the
// images and, on a real click (isTrusted), asks main to stop. The sandbox loads no other local file, so
// the channel names are repeated in share-preview.ts.
const VIEW_CHANNEL = 'share:view';
const READY_CHANNEL = 'share:ready';
const PAINTED_CHANNEL = 'share:painted';
const STOP_CHANNEL = 'share:stop';

type View = { kind: 'chosen' } | { kind: 'frame'; jpeg: string };

/** Resolves after the next frame was painted: the first callback runs before that paint, the second after it. */
const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

document.addEventListener('DOMContentLoaded', () => {
  const stop = document.getElementById('stop');
  const hint = document.getElementById('hint');
  const image = document.getElementById('frame');
  if (!(stop instanceof HTMLButtonElement) || !hint || !(image instanceof HTMLImageElement)) return;
  stop.addEventListener('click', event => { if (event.isTrusted) ipcRenderer.send(STOP_CHANNEL); });
  stop.focus();
  ipcRenderer.on(VIEW_CHANNEL, (_event, view: View) => {
    if (view.kind === 'chosen') {
      hint.textContent = 'Fenêtre choisie. L’image arrive…';
      return;
    }
    image.src = `data:image/jpeg;base64,${view.jpeg}`;
    void image.decode().then(async () => {
      image.hidden = false;
      hint.hidden = true;
      await afterPaint();
      ipcRenderer.send(PAINTED_CHANNEL, true);
    }, () => ipcRenderer.send(PAINTED_CHANNEL, false));
  });
  ipcRenderer.send(READY_CHANNEL);
}, { once: true });
