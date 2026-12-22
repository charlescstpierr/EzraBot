// docs/desktop.md#outil-bureau
import { z } from 'zod';
import { DESKTOP_EFFECTS, readable, type DesktopGesture } from './desktop-pilot.js';
import type { ToolSpec } from './engine.js';

/** What the Bot may ask of the desktop, and what it means on the last image the Bot received. */
export const LOOK = 'desktop_look';
export const ACT = 'desktop_act';

/** Counted once the target is cleaned. One character names nothing. */
const TARGET_MIN = 2;
const TARGET_MAX = 80;
/** A sensitive gesture's zone shows what will happen: a dialog or a window, never a bare icon. Counted on the shown image, once inside it. */
const ZONE_MIN = { width: 64, height: 32 } as const;

export const LOOK_SPEC: ToolSpec = {
  name: LOOK,
  description: 'Montre l’écran de la personne, sans rien toucher. À appeler avant le premier geste, ou quand l’écran met du temps à changer : '
    + 'chaque geste rend déjà l’image suivante.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
};
const pixels = (what: string) => ({ type: 'integer', minimum: 0, description: `${what}, en pixels de la dernière image. (0, 0) est en haut à gauche.` });
export const ACT_SPEC: ToolSpec = {
  name: ACT,
  description: 'Fait un seul geste sur l’écran de la personne, puis montre l’écran qui suit. Champs selon `action` : `click`, `double_click` et '
    + '`right_click` : x, y. `scroll` : x, y, direction, amount. `type` : text. `keys` : keys. Clique dans un champ avant d’y taper. '
    + 'Un geste dont l’effet n’est pas `none` attend la réponse de la personne : il lui faut aussi `zone`.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['image', 'action', 'effect', 'target'],
    properties: {
      image: { type: 'string', description: 'Nom de la dernière image reçue, celle qui sert à choisir ce geste.' },
      action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'type', 'keys', 'scroll'] },
      effect: {
        type: 'string', enum: ['none', ...DESKTOP_EFFECTS],
        description: 'Ce que ce geste provoque. `none` : ouvrir, naviguer, chercher, écrire ou enregistrer un document ou un brouillon. '
          + '`send` : envoyer ou soumettre. `publish` : publier ou partager. '
          + '`pay` : payer, acheter, commander. `delete` : supprimer ou perdre un travail. `install` : installer '
          + 'ou mettre à jour. `password` : montrer, copier ou enregistrer un mot de passe. `setting` : changer un réglage ou un droit. '
          + '`other` : valider, accepter, lancer une commande. Dans le doute, `other`.',
      },
      target: {
        type: 'string', minLength: TARGET_MIN, maxLength: TARGET_MAX,
        description: 'Ce que tu vises, avec le texte exact du bouton, du champ ou de la fenêtre : « bouton Envoyer », « champ de recherche ». '
          + 'Avec Tab : l’élément où il arrive.',
      },
      x: pixels('Abscisse'), y: pixels('Ordonnée'),
      text: {
        type: 'string', minLength: 1, maxLength: 200,
        description: 'Texte à taper. Un retour à la ligne presse Entrée. Si Entrée envoie ou lance quelque chose : un seul, à la fin. Pas de tabulation.',
      },
      keys: {
        type: 'array', minItems: 1, maxItems: 4, items: { type: 'string' },
        description: 'Touches pressées ensemble : ctrl, alt, shift, super, enter, tab, escape, backspace, delete, up, down, left, right, home, end, pageup, '
          + 'pagedown, space, f1 à f12, ou un caractère.',
      },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'integer', minimum: 1, maximum: 20, description: 'Crans de la molette.' },
      zone: {
        type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
        description: 'La fenêtre ou la boîte de dialogue qui montre ce qui va se passer, en pixels de la dernière image. '
          + `Au moins ${ZONE_MIN.width} × ${ZONE_MIN.height} dans l’image. Le geste part seulement si elle n’a pas changé.`,
        properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
      },
    },
  },
};

const pixel = z.number().min(0).max(16_383);
const whole = z.number().int().min(0).max(16_383);
const Zone = z.strictObject({ x: whole, y: whole, width: whole.min(ZONE_MIN.width), height: whole.min(ZONE_MIN.height) });
type Zone = z.infer<typeof Zone>;
/** On one line, without the characters that show nothing or turn the text around. */
const Target = z.string().transform(text => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
  .replace(/[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').replace(/\s+/g, ' ').trim())
  .refine(text => readable(text) && [...text].length >= TARGET_MIN && [...text].length <= TARGET_MAX);
const common = { image: z.string(), effect: z.enum(['none', ...DESKTOP_EFFECTS]), target: Target, zone: Zone.optional() };
const point = { x: pixel, y: pixel };
const ActArgs = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['click', 'double_click', 'right_click']), ...common, ...point }),
  z.strictObject({
    action: z.literal('scroll'), ...common, ...point, direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().int().min(1).max(20),
  }),
  z.strictObject({ action: z.literal('type'), ...common, text: z.string().min(1) }),
  z.strictObject({ action: z.literal('keys'), ...common, keys: z.array(z.string().min(1)).min(1).max(4) }),
]);
export type ActArgs = z.infer<typeof ActArgs>;
/** Some models fill every field they do not use with null. */
const withoutNulls = (raw: unknown): unknown => (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
  ? Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null)) : raw);

/** The last image the Bot received: its size on the Bot's side, and the size of the whole screen, where gestures land. */
export type Shown = { image: string; shown: { width: number; height: number }; full: { width: number; height: number } };

/** The pixel of the screen under the middle of a pixel of the shown image. */
export function toScreen(at: { x: number; y: number }, { shown, full }: Shown): { x: number; y: number } {
  const along = (value: number, from: number, to: number) => Math.min(to - 1, Math.floor((Math.floor(value) + 0.5) * to / from));
  return { x: along(at.x, shown.width, full.width), y: along(at.y, shown.height, full.height) };
}

/** The part of a zone that lies on the shown image, or null when too little of it is left to show anything. */
function visible({ x, y, width, height }: Zone, { shown }: Shown): Zone | null {
  const part = { x, y, width: Math.min(width, shown.width - x), height: Math.min(height, shown.height - y) };
  return part.width >= ZONE_MIN.width && part.height >= ZONE_MIN.height ? part : null;
}

/** The part of the screen a zone of the shown image covers, up to the edges of the image. Null when the image shows too little of it. */
export function zoneToScreen(zone: Zone, last: Shown): Zone | null {
  const part = visible(zone, last);
  if (!part) return null;
  const { shown, full } = last;
  const [across, down] = [full.width / shown.width, full.height / shown.height];
  const left = Math.floor(part.x * across);
  const top = Math.floor(part.y * down);
  const right = Math.min(full.width, Math.ceil((part.x + part.width) * across));
  const bottom = Math.min(full.height, Math.ceil((part.y + part.height) * down));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const KEY_NAMES: Readonly<Record<string, string>> = {
  control: 'ctrl', return: 'enter', esc: 'escape', del: 'delete', meta: 'super', win: 'super', page_up: 'pageup', page_down: 'pagedown', ' ': 'space',
};
const keyName = (key: string): string => {
  const name = [...key].length > 1 ? key.toLowerCase() : key;
  return KEY_NAMES[name] ?? name;
};
const SCROLLS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as const;

/** The gesture on the whole screen, or null when its point or its zone is not on the shown image. */
export function gestureOf(args: ActArgs, last: Shown): DesktopGesture | null {
  const zone = args.zone && zoneToScreen(args.zone, last);
  if (zone === null) return null;
  const seen = { image: last.image, ...(zone ? { zone } : {}) };
  if (args.action === 'type') return { kind: 'type', text: args.text, seen };
  if (args.action === 'keys') return { kind: 'keys', keys: args.keys.map(keyName), seen };
  if (args.x >= last.shown.width || args.y >= last.shown.height) return null;
  const at = toScreen(args, last);
  if (args.action === 'scroll') {
    const [dx, dy] = SCROLLS[args.direction];
    return { kind: 'scroll', ...at, dx: dx * args.amount, dy: dy * args.amount, seen };
  }
  return { kind: 'click', ...at, button: args.action === 'right_click' ? 'right' : 'left', count: args.action === 'double_click' ? 2 : 1, seen };
}

/** The arguments of a call, or the names of the fields that are wrong. */
export function parseAct(raw: unknown): { ok: true; args: ActArgs } | { ok: false; fields: string } {
  const parsed = ActArgs.safeParse(withoutNulls(raw));
  if (parsed.success) return { ok: true, args: parsed.data };
  return { ok: false, fields: [...new Set(parsed.error.issues.map(issue => issue.path.join('.') || 'action'))].join(', ') };
}
