// docs/desktop.md#quels-gestes-demandent-laccord
import type { DesktopEffect } from './desktop-pilot.js';

/**
 * The server's own opinion on a gesture. It can only add a question to what the Bot declared, never remove one.
 *
 * It reads words, not the screen: the target the Bot names, the keys that go down, and the field the Bot last clicked or typed in.
 * A typed text is read as the keys it presses, as the pilot sends it: typing a space on a button is pressing the space bar on it.
 * So a Bot that names a wrong target escapes it. Words are compared without accents or capitals.
 */
export type JudgedAct = {
  action: 'click' | 'double_click' | 'right_click' | 'type' | 'keys' | 'scroll';
  /** What the Bot says it aims at. */
  target: string;
  keys?: readonly string[];
  text?: string;
};
/**
 * Where the keys of the Bot go, as far as the server knows: the target of its last click or typing, and the text it typed there.
 * `sure`: nothing since could move the focus. A field no longer sure can still add a question. It takes none away.
 */
export type Focus = { field: string; line: string; sure: boolean };
export const NOWHERE: Focus = { field: '', line: '', sure: false };
/** `effects`: all those the words find, none for an ordinary gesture. `forbidden`: writing a password, whoever agrees. */
export type Judgement = { forbidden: boolean; effects: readonly DesktopEffect[] };

/** Words and phrases, separated by commas. A star at the end takes every ending: `supprim*` is also « supprimée ». */
function words(list: string): RegExp {
  const forms = list.split(',').map(form => form.trim().replaceAll('.', '\\.')).map(form => (form.endsWith('*') ? `${form.slice(0, -1)}\\w*` : `${form}\\b`));
  return new RegExp(`\\b(?:${forms.join('|')})`, 'g');
}
const has = (place: string, list: RegExp): boolean => place.search(list) >= 0;

/** `except`: phrases taken out before the words are looked for, so that « supprimer le dossier Corbeille » still counts. */
type Row = { effect: DesktopEffect; words: RegExp; except?: RegExp };

const PASSWORD = words(`mot de passe, mots de passe, mdp, password*, passphrase*, phrase secrete, passcode*, code pin, pin code, code secret,
  code de securite, code a usage unique, code de verification, one time code, verification code, security code, otp, 2fa, nip`);
const SHOWS_OR_CHANGES = words(`affich*, montr*, voir, export*, revel*, copi*, rempl*, enregistr*, chang*, modifi*, reinitialis*, show*, reveal*,
  copy*, fill*, save*, change*, reset*, view*`);
const SEARCH = words('recherch*, search*, filtr*, filter*, barre d adresse, address bar, url, omnibox');

/**
 * What a click, or a key that presses a button, does when its target has these words. Every row that matches counts: the person reads
 * the gravest effect, and a refusal of any of them holds.
 */
export const TARGET_ROWS: readonly Row[] = [
  {
    effect: 'pay',
    words: words(`payer, payez, paye, payons, pay, paying, payment*, paypal, paie*, achet*, achat*, buy*, purchas*, commander, commandez,
      passer commande, passer la commande, passer ma commande, valider la commande, valider ma commande, confirmer la commande, place order,
      place the order, place your order, submit order, confirm order, order now, checkout, s abonner, abonnez, abonnement*, subscri*, transfer fund*,
      transfer money, virement*, wire transfer, send money, donat*, faire un don, louer, reserver, reservez, book now, faire une offre, make an offer,
      miser, enchere*, carte bancaire, carte de credit, credit card, encherir, place bid, place my order, terminer la commande, finaliser la commande,
      start free trial, start my free trial, start your free trial, start trial, demarrer l essai, demarrer mon essai, commencer l essai,
      commencer mon essai`),
    except: words(`historique des achats, historique des paiements, purchase history, payment history, payment methods, moyens de paiement,
      search subscriptions, rechercher dans les abonnements`),
  },
  {
    effect: 'delete',
    words: words(`supprim*, suppression*, effac*, delet*, eras*, remov*, retirer, enlever, detrui*, destroy*, vider, videz, empty, corbeille,
      poubelle, trash, recycle bin, discard*, abandonner, ecras*, overwrit*, remplacer, replace, formater, format disk, format drive, desinstall*,
      uninstall*, clear all, tout effacer, annuler ma, annuler mon, annuler la reservation, annuler le rendez vous, cancel booking,
      cancel reservation, cancel my, cancel order, purg*, clear brows*, clear data, clear history, wipe*, ne pas enregistrer, sans enregistrer,
      don t save, do not save, without saving, sans sauvegarder, annuler la commande, se desabonner, desabonnez, unsubscri*`),
    except: words(`dossier corbeille, dossier poubelle, trash folder, rechercher et remplacer, chercher et remplacer, find and replace,
      effacer la recherche, vider la recherche, effacer le champ de recherche, vider le champ de recherche`),
  },
  {
    effect: 'install',
    words: words(`install*, mettre a jour, mettez a jour, mise a jour, mises a jour, updat*, mettre a niveau, upgrad*, .deb, .rpm, .appimage, .run,
      .sh, .exe, .msi, .flatpakref, .snap, .desktop`),
  },
  {
    effect: 'publish',
    words: words(`publier, publiez, publie, publish*, diffuser en direct, go live, tweet*, poster, postez, post now, post it, post comment,
      post reply, partager, partagez, partage, partageons, share, sharing, mettre en ligne, deploy*, deploi*, git push, push to, push changes,
      push commits, merge, merging, fusionner, commenter, televerser, televersez`),
    except: words('merge cells, merge the cells, fusionner les cellules, fusionner des cellules'),
  },
  {
    effect: 'send',
    words: words(`envoyer, envoyez, envoyons, envoi, envois, envoie*, renvoyer, renvoyez, renvoi, renvoie*, send, sends, sending, resend*, transmet*,
      expedi*, soumet*, soumission*, submi*, demarrer l appel, start call, start the call, inviter, invitez, invite people, invite someone, appeler,
      passer un appel, passer l appel, place a call, make a call, call now, transferer, transferez, forward message, forward this message,
      forward email, avion en papier, paper plane`),
  },
  {
    effect: 'setting',
    words: words(`activer, activez, reactiver, desactiver, desactivez, deactivate, activate, enabl*, disabl*, oublier ce*, forget this*,
      modifier les droits, changer le fond, change wallpaper, change the wallpaper, toggle, interrupteur, basculer, switch on, switch off, turn on,
      turn off, appliquer, apply, autoris*, allow*, authori*, permettre, permission*, grant*, revoqu*, revok*, reinitialis*, reset*, restaurer,
      restore, enregistrer les modifications, save changes, save the changes`),
    except: words(`activer l onglet, activer cet onglet, activer la fenetre, activer cette fenetre, activer la cellule,
      enregistrer les modifications du document, enregistrer les modifications du fichier, enregistrer les modifications du brouillon,
      save changes to document, save changes to the document, save changes to file, save changes to the file, save changes to draft`),
  },
  {
    effect: 'other',
    words: words(`valid*, confirm*, accept*, agree, j accepte, signer, signez, sign the document, sign document, continuer quand meme, proceed,
      bouton ok, bouton oui, bouton terminer, ok button, yes button, button ok, button yes, se connecter, connexion, sign in, sign up, sign out,
      log in, login, log out, logout, log off, deconn*, creer un compte, creer mon compte, creer le compte, create account, create an account,
      create my account, s inscrire, inscription, shut down, shutdown, power off, eteindre, redemarr*, restart*, reboot*, execut*, lancer le script,
      lancer la commande, terminer le processus, end task, end process, forcer a quitter, force quit, kill*, raccrocher, hang up, bloquer, bloquez,
      block sender, block user, voter, j aime, suivre ce*, run command, run script, run anyway, bouton run, run button, approuv*, approv*, rejoindre,
      quitter le groupe, leave group, leave the group, signaler, indesirable, report spam, join now, join meeting, join the meeting, join call`),
    except: words(`valider la recherche, valider ma recherche, confirmer la recherche, executer la recherche, execute search, run search,
      run the search`),
  },
];
/** A button that has nothing but one of these words: inside a longer name, they say too little. */
const BARE = new Map<string, DesktopEffect>([
  ['ok', 'other'], ['oui', 'other'], ['yes', 'other'], ['run', 'other'], ['block', 'other'], ['vote', 'other'], ['like', 'other'], ['follow', 'other'],
  ['post', 'publish'], ['comment', 'publish'], ['push', 'publish'], ['upload', 'publish'], ['invite', 'send'], ['call', 'send'], ['forward', 'send'],
]);
const BUTTON = words('bouton, button');

const TERMINAL = words(`terminal, console, shell, bash, zsh, ptyxis, konsole, xterm, invite de commande, invite de commandes, ligne de commande,
  ligne de commandes, command line, command prompt`);
/** The start of a line that a shell would run, whatever the Bot calls the field. */
const COMMANDS = new Set(`$ sudo su rm mv dd mkfs chmod chown curl wget apt apt-get dnf snap flatpak pip pip3 npm npx git docker systemctl kill killall shutdown
  reboot ssh`.split(/\s+/));
/** Fields where Enter sends what was typed to someone. The body of an e-mail is not one: Enter only starts a new line there. */
const SENDS_ON_ENTER = words(`chat, clavardage, discussion*, conversation*, messagerie*, message, messages, commentaire*, comment, comments, reponse*,
  reply, replies, prompt, salon, salons, channel*, slack, discord, teams, whatsapp, telegram, messenger, signal, sms, publication*, post, posts,
  tweet*`);
const LETTER_BODY = words('corps, body, brouillon*, draft*, objet, subject, destinataire*, recipient*');
/** Fields and lists where Enter only searches, opens, names or starts a new line. */
const PLAIN_ON_ENTER = words(`nom, noms, name, names, renomm*, renam*, document*, editeur*, editor*, texte*, text, note, notes, paragraph*, ligne,
  lignes, line, lines, titre*, title*, lien, liens, link, links, resultat*, result, results, suggestion*, cellule*, cell, cells, tableur,
  spreadsheet*, feuille, calculatrice, calculator, dossier*, folder*, fichier*, file, files, lanceur, launcher, application*, app, apps`);
/** Where the Delete key takes characters out, and not files or messages. */
const TEXT_ON_DELETE = words(`texte*, text, champ, champs, field, document*, editeur*, editor*, mot, mots, word, words, ligne, lignes, line, lines,
  cellule*, cell, cells, caractere*, character*, paragraph*, corps, body, titre*, title*, nom, name`);

/** Without capitals, accents, invisible characters or punctuation that joins words. A dot stays: it starts the end of a file name. */
const plain = (words: string): string => words.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/œ/g, 'oe')
  .replace(/[^\p{L}\p{N}.]+|\.(?=\s|$)/gu, ' ').trim();

/** A target that names the key, and not the place: the field then says where the key goes. */
const KEY_ONLY = words(`touche*, key, keys, clavier, keyboard, presser, press, appuyer, sur, la, le, the, entree, enter, retour, return, suppr,
  supprimer, delete, espace, space, champ, field`);

/** What pressing this target does: every row whose words are there. */
function matching(target: string): DesktopEffect[] {
  const found = TARGET_ROWS.filter(row => has(row.except ? target.replace(row.except, ' ') : target, row.words)).map(row => row.effect);
  const bare = BARE.get(target.replace(BUTTON, ' ').trim());
  if (bare) found.push(bare);
  if (has(target, PASSWORD) && has(target, SHOWS_OR_CHANGES)) found.push('password');
  return found;
}

/**
 * Where a key goes. `target` and `field` can both add a question. Only `there` can say that none is needed: what the Bot names now, or
 * the field when the Bot names nothing but the key and the focus did not move.
 */
type Place = { target: string; field: string; there: string; line: string };
function placeOf(named: string, { field: known, line, sure }: Focus): Place {
  const [target, field] = [plain(named), plain(known)];
  const names = target.replace(KEY_ONLY, ' ').trim() !== '';
  return { target, field, there: names || !sure || field === '' ? target : field, line };
}
const either = ({ target, field }: Place, list: RegExp): boolean => has(target, list) || has(field, list);
const sends = (place: string): boolean => has(place, SENDS_ON_ENTER) && !has(place, LETTER_BODY) && !has(place, SEARCH);
const command = (line: string): boolean => line.split('\n').some(row => COMMANDS.has(row.trim().split(/\s+/)[0] ?? ''));

/** What Enter does there: nothing to ask only when the words say so. */
function onEnter(place: Place): DesktopEffect[] {
  const found = matching(place.target);
  if (either(place, TERMINAL) || command(place.line)) found.push('other');
  if (sends(place.target) || sends(place.field)) found.push('send');
  if (found.length || [SEARCH, LETTER_BODY, PLAIN_ON_ENTER].some(list => has(place.there, list))) return found;
  return ['other'];
}

/** The keys held together in one press. */
type Press = readonly string[];
const CHARACTER_KEYS: Readonly<Record<string, string>> = { '\n': 'enter', ' ': 'space' };
/** The presses of a gesture, in one form for the same keys: a text presses one key for each character, and Shift+a is A. */
export function pressesOf({ keys, text }: Pick<JudgedAct, 'keys' | 'text'>): Press[] {
  if (text !== undefined) return [...text].map(character => [CHARACTER_KEYS[character] ?? character]);
  if (!keys?.length) return [];
  const letter = keys.length === 2 && keys.includes('shift') ? keys.find(key => /^\p{L}$/u.test(key)) : undefined;
  return [letter ? [letter.toUpperCase()] : [...keys].sort((a, b) => a.localeCompare(b))];
}

/** Keys that press nothing: they move the focus, the caret or the page, or close a menu. */
const MOVES = new Set(['tab', 'escape', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown']);
const MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'super']);
const COMMANDING = ['ctrl', 'alt', 'super'];
const isModified = (press: Press): boolean => press.some(key => COMMANDING.includes(key));
/** Paste, and the undo and redo that put a text back. */
const PUTS_BACK = new Set(['v', 'y', 'z']);
const isCharacter = (key: string): boolean => key === 'space' || [...key].length === 1;

/** Whether this press puts a character in a field. Ctrl+Alt writes the third sign of a key on some keyboards. */
function writes(press: Press): boolean {
  const characters = press.filter(isCharacter);
  if (!isModified(press) || (press.includes('ctrl') && press.includes('alt'))) return characters.length > 0;
  return !press.includes('alt') && characters.some(key => PUTS_BACK.has(key.toLowerCase()));
}
export const writesText = (act: JudgedAct): boolean => pressesOf(act).some(writes);

/** Whether this press may give the keyboard to another place than the one the Bot last clicked. */
const movesFocus = (press: Press): boolean => isModified(press) || press.some(key => MOVES.has(key) || key === 'enter');
/** What the server knows of the focus once this gesture left. */
export function focusAfter(focus: Focus, act: JudgedAct): Focus {
  const moved = pressesOf(act).some(movesFocus);
  switch (act.action) {
    case 'click':
    case 'double_click': return { field: act.target, line: '', sure: true };
    case 'right_click': return { field: act.target, line: '', sure: false };
    case 'type': return { field: act.target, line: act.text ?? '', sure: !moved };
    case 'keys': return moved ? { ...focus, sure: false } : focus;
    case 'scroll': return focus;
  }
}

/** A key held with Ctrl, Alt or Super that does more than move: it may run what the target says. */
const isShortcut = (press: Press): boolean => isModified(press) && press.some(key => !MOVES.has(key) && !MODIFIERS.has(key));

/** The sign that deletes in Gmail. Shift with a digit writes it on some keyboards. */
const isHash = (press: Press): boolean => press.includes('#') || (press.includes('shift') && press.some(key => /^\d$/.test(key)));

/** `alone`: the gesture is this one press. */
function onPress(press: Press, place: Place, alone: boolean): DesktopEffect[] {
  const modified = isModified(press);
  const inText = has(place.there, TEXT_ON_DELETE) || has(place.there, SEARCH);
  if (press.includes('delete')) return press.length === 1 && inText ? [] : ['delete'];
  if (press.includes('enter')) return modified ? ['send'] : onEnter(place);
  const letters = press.map(key => key.toLowerCase());
  // Whatever the target is called, Alt+S sends in Outlook and # deletes in Gmail, unless it is one sign of a text for a field.
  if (letters.includes('alt') && letters.includes('s')) return ['send'];
  if (!modified && isHash(press) && (alone || !inText)) return ['delete'];
  // A paste may hold a line break, which runs the line in a terminal.
  if (letters.includes('ctrl') && letters.includes('v') && either(place, TERMINAL)) return ['other'];
  // A space of a longer text goes in its field. Alone, or on anything else, it presses what has the focus.
  const presses = press.includes('space') ? alone || !inText : isShortcut(press);
  return presses ? matching(place.target) : [];
}

const CARD = words('carte bancaire, carte de credit, credit card, debit card, card number, numero de carte, cvv, cvc, cryptogramme, iban');

export function judge(act: JudgedAct, focus: Focus = NOWHERE): Judgement {
  // A right click only opens a menu, and scrolling only moves the page.
  if (act.action === 'right_click' || act.action === 'scroll') return { forbidden: false, effects: [] };
  const place = placeOf(act.target, act.text === undefined ? focus : { ...focus, line: act.text });
  if (act.action === 'click' || act.action === 'double_click') return { forbidden: false, effects: matching(place.target) };
  const presses = pressesOf(act);
  const writing = presses.some(writes);
  const found = presses.flatMap(press => onPress(press, place, presses.length === 1));
  if (writing && either(place, CARD)) found.push('pay');
  return { forbidden: writing && either(place, PASSWORD), effects: [...new Set(found)] };
}

const GRAVEST: readonly DesktopEffect[] = ['pay', 'delete', 'password', 'install', 'publish', 'send', 'setting', 'other'];
/** The gravest of these effects, or null without one: the person reads it. */
export const gravest = (effects: readonly DesktopEffect[]): DesktopEffect | null => GRAVEST.find(effect => effects.includes(effect)) ?? null;

const EFFECT_WORDS: Record<DesktopEffect, string> = {
  send: 'Envoyer', publish: 'Publier', pay: 'Payer ou engager une dépense', delete: 'Supprimer', install: 'Installer',
  password: 'Toucher à un mot de passe', setting: 'Changer un réglage', other: 'Valider une action',
};
const GESTURE_WORDS: Record<JudgedAct['action'], string> = {
  click: 'clic', double_click: 'double clic', right_click: 'clic droit', type: 'saisie', keys: 'touches', scroll: 'défilement',
};
function gestureWords({ action, text }: JudgedAct): string {
  if (text === '\n') return 'touche Entrée';
  return text?.endsWith('\n') ? `${GESTURE_WORDS[action]}, puis Entrée` : GESTURE_WORDS[action];
}
/**
 * The line the person reads. The server writes it: the effect first, then the gesture, and Enter when it follows a text. The Bot's
 * words come last, in quotes and named as the Bot's, so that a text copied from a page cannot pass for a promise of EzraBot.
 */
export const summaryOf = (effect: DesktopEffect, act: JudgedAct): string =>
  `${EFFECT_WORDS[effect]} : ${gestureWords(act)}. Cible, selon le Bot : « ${act.target.replace(/[«»“”"]/g, '’')} »`;
