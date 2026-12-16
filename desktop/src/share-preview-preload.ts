import { ipcRenderer } from 'electron';

// The preview page has no script and the preload exposes nothing to it. This isolated world draws the
// newest image and, on a real click (isTrusted), asks main to stop. The sandbox loads no other local
// file, so the channel names are repeated in share-preview.ts.
const VIEW_CHANNEL = 'share:view';
const STOP_CHANNEL = 'share:stop';

type View = { kind: 'previewing' } | { kind: 'frame'; jpeg: string };

let latest: View | null = null;
let paint: ((view: View) => void) | null = null;

ipcRenderer.on(VIEW_CHANNEL, (_event, view: View) => {
  latest = view;
  paint?.(view);
});

document.addEventListener('DOMContentLoaded', () => {
  const stop = document.getElementById('stop');
  const hint = document.getElementById('hint');
  const image = document.getElementById('frame');
  if (!(stop instanceof HTMLButtonElement) || !hint || !(image instanceof HTMLImageElement)) return;
  stop.addEventListener('click', event => { if (event.isTrusted) ipcRenderer.send(STOP_CHANNEL); });
  stop.focus();
  paint = view => {
    if (view.kind === 'previewing') {
      hint.textContent = 'Fenêtre choisie. L’image arrive…';
      return;
    }
    image.src = `data:image/jpeg;base64,${view.jpeg}`;
    image.hidden = false;
    hint.hidden = true;
  };
  if (latest) paint(latest);
}, { once: true });
