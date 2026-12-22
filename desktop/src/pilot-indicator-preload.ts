import { ipcRenderer } from 'electron';

// The indicator page has no script and the preload exposes nothing to it. This isolated world updates the text and,
// on a real click (isTrusted), asks main to stop. The sandbox loads no other local file, so the channel names are
// repeated in pilot-indicator.ts.
const VIEW_CHANNEL = 'pilot:view';
const READY_CHANNEL = 'pilot:ready';
const STOP_CHANNEL = 'pilot:stop';

type View = { kind: 'acting'; shortcut: boolean } | { kind: 'asking'; on: boolean };

document.addEventListener('DOMContentLoaded', () => {
  const stop = document.getElementById('stop');
  const [title, status, consent, move, asking, shortcut, noShortcut] = ['title', 'status', 'consent', 'move', 'asking', 'shortcut', 'no-shortcut']
    .map(id => document.getElementById(id));
  if (!(stop instanceof HTMLButtonElement) || !title || !status || !consent || !move || !asking || !shortcut || !noShortcut) return;
  stop.addEventListener('click', event => { if (event.isTrusted) ipcRenderer.send(STOP_CHANNEL); });
  stop.focus();
  ipcRenderer.on(VIEW_CHANNEL, (_event, view: View) => {
    if (view.kind === 'asking') {
      asking.hidden = !view.on;
      move.hidden = view.on;
      return;
    }
    document.body.classList.add('acting');
    title.textContent = 'Le Bot agit sur votre bureau';
    status.textContent = 'Contrôle accordé dans GNOME';
    consent.hidden = true;
    move.hidden = false;
    shortcut.hidden = !view.shortcut;
    noShortcut.hidden = view.shortcut;
  });
  ipcRenderer.send(READY_CHANNEL);
}, { once: true });
