import { ipcRenderer, webFrame } from 'electron';
import type { WidgetCommand, WidgetDrawing, WidgetView } from './mode-widget';

// The widget page has no script and this preload exposes nothing to it. This isolated world draws what main
// sends and, on a real click or key press (isTrusted), sends one command. The sandbox loads no other local file,
// so the channel names are repeated in widget-window.ts.
const STATE_CHANNEL = 'widget:state';
const READY_CHANNEL = 'widget:ready';
const COMMAND_CHANNEL = 'widget:command';
const SIZE_CHANNEL = 'widget:size';
/** The margin around the card, in CSS pixels, that holds its shadow. */
const MARGIN = 4;
const ZOOM = { min: 1, max: 2, step: 0.25 };

const NEXT_VIEW: Record<WidgetView, WidgetView> = { icon: 'bar', bar: 'panel', panel: 'bar' };
const VIEW_OF: Partial<Record<WidgetCommand, WidgetView>> = { 'view:icon': 'icon', 'view:bar': 'bar', 'view:panel': 'panel' };
/** Ctrl with these keys zooms the widget, as in a browser. */
const ZOOM_KEYS: Record<string, (zoom: number) => number> = {
  '+': zoom => zoom + ZOOM.step, '=': zoom => zoom + ZOOM.step, '-': zoom => zoom - ZOOM.step, '0': () => 1,
};
const FACE_LABEL: Record<WidgetView, (name: string) => string> = {
  icon: name => `Afficher la barre de ${name}`,
  bar: name => `Ouvrir le panneau de ${name}`,
  panel: name => `Fermer le panneau de ${name}`,
};

/** The texts of the page. Each is set as text: nothing from main becomes markup. */
function drawTexts(next: WidgetDrawing, slots: Record<'name' | 'thread' | 'activity' | 'reply' | 'details', HTMLElement>): void {
  slots.name.textContent = next.botName;
  // Two elements: a long thread title is cut, never what the Bot does.
  slots.thread.textContent = next.threadTitle;
  slots.activity.textContent = ` · ${next.status}`;
  slots.reply.textContent = next.reply || 'Écrivez dans le fil. La réponse du Bot s’affiche ici.';
  slots.reply.classList.toggle('empty', !next.reply);
  slots.details.replaceChildren(...next.details.flatMap(({ label, value }) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    return [term, description];
  }));
}

document.addEventListener('DOMContentLoaded', () => {
  const byId = (id: string) => document.getElementById(id);
  const root = byId('widget');
  const buttons = Object.fromEntries(['face', 'stop', 'more', 'share-stop', 'share-start', 'open-thread', 'to-icon']
    .map(id => [id, byId(id)])) as Record<string, HTMLElement | null>;
  const [name, thread, activity, reply, details, live] = ['name', 'thread', 'activity', 'reply', 'details', 'live'].map(byId);
  const allButtons = Object.values(buttons).every(button => button instanceof HTMLButtonElement);
  if (!root || !name || !thread || !activity || !reply || !details || !live || !allButtons) return;
  const button = (id: string) => buttons[id] as HTMLButtonElement;

  let drawn: WidgetDrawing | null = null;
  let announced = '';
  const view = () => (root.dataset.view ?? 'bar') as WidgetView;
  /** A view change shows at once, before main answers: the widget answers the hand, not the round trip. */
  const setView = (next: WidgetView) => {
    root.dataset.view = next;
    const botName = drawn?.botName ?? '';
    button('face').setAttribute('aria-label', FACE_LABEL[next](botName));
    button('face').title = botName;
    const open = next === 'panel';
    button('more').setAttribute('aria-expanded', String(open));
    button('more').setAttribute('aria-label', open ? 'Fermer le panneau' : 'Ouvrir le panneau');
    // A button that just disappeared must not keep the keyboard focus.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body && focused.offsetParent === null) button('face').focus();
  };
  const send = (command: WidgetCommand) => {
    const local = VIEW_OF[command];
    if (local) setView(local);
    ipcRenderer.send(COMMAND_CHANNEL, command);
  };
  const on = (id: string, command: () => WidgetCommand) =>
    button(id).addEventListener('click', event => { if (event.isTrusted) send(command()); });

  on('face', () => `view:${NEXT_VIEW[view()]}`);
  on('more', () => (view() === 'panel' ? 'view:bar' : 'view:panel'));
  on('stop', () => 'stop');
  on('share-stop', () => 'share-stop');
  on('share-start', () => 'share-start');
  on('open-thread', () => 'open-thread');
  on('to-icon', () => 'view:icon');

  const reportSize = () => {
    const zoom = webFrame.getZoomFactor();
    ipcRenderer.send(SIZE_CHANNEL, (root.offsetWidth + 2 * MARGIN) * zoom, (root.offsetHeight + 2 * MARGIN) * zoom);
  };
  new ResizeObserver(reportSize).observe(root);

  document.addEventListener('keydown', event => {
    if (!event.isTrusted) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      // Échap folds an open panel first; from the bar or the icon it stops the mode.
      send(view() === 'panel' ? 'view:bar' : 'stop');
      return;
    }
    const zoomed = event.ctrlKey && !event.altKey && !event.metaKey ? ZOOM_KEYS[event.key] : undefined;
    if (!zoomed) return;
    event.preventDefault();
    webFrame.setZoomFactor(Math.min(ZOOM.max, Math.max(ZOOM.min, zoomed(webFrame.getZoomFactor()))));
    reportSize();
  });

  ipcRenderer.on(STATE_CHANNEL, (_event, next: WidgetDrawing) => {
    drawn = next;
    root.dataset.activity = next.activity;
    drawTexts(next, { name, thread, activity, reply, details });
    button('share-start').hidden = !next.shareStart;
    button('share-stop').hidden = !next.shareStop;
    setView(next.view);
    // A screen reader hears each new activity once, not every word of the reply.
    const said = `${next.botName} : ${next.status}`;
    if (said !== announced) {
      announced = said;
      live.textContent = said;
    }
  });
  ipcRenderer.send(READY_CHANNEL);
}, { once: true });
