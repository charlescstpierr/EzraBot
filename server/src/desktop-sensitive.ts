// docs/desktop.md#quels-gestes-demandent-laccord
import type { DesktopEffect } from './desktop-pilot.js';

/**
 * The server's own opinion on a gesture. It can only add a question to what the Bot declared, never remove one.
 *
 * It reads words, not the screen: the target the Bot names, the keys, whether the typed text holds a line break, and the field the
 * Bot last clicked or typed in. So a Bot that names a wrong target escapes it. Words are compared without accents or capitals.
 */
export type JudgedAct = {
  action: 'click' | 'double_click' | 'right_click' | 'type' | 'keys' | 'scroll';
  /** What the Bot says it aims at. */
  target: string;
  keys?: readonly string[];
  text?: string;
};
/** `password`: never typed by the Bot, whoever agrees. */
export type Judgement = { kind: 'ordinary' } | { kind: 'forbidden' } | { kind: 'sensitive'; effect: DesktopEffect };

/** Words and phrases, separated by commas. A star at the end takes every ending: `supprim*` is also « supprimée ». */
function words(list: string): RegExp {
  const forms = list.split(',').map(form => form.trim().replaceAll('.', '\\.')).map(form => (form.endsWith('*') ? `${form.slice(0, -1)}\\w*` : `${form}\\b`));
  return new RegExp(`\\b(?:${forms.join('|')})`, 'g');
}
const has = (place: string, list: RegExp): boolean => place.search(list) >= 0;

/** `except`: phrases taken out before the words are looked for, so that « supprimer le dossier Corbeille » still counts. */
type Row = { effect: DesktopEffect; words: RegExp; except?: RegExp };

const PASSWORD = words(`mot de passe, mots de passe, mdp, password*, passphrase*, phrase secrete, passcode*, code pin, pin code, code secret,
  code de securite, code a usage unique, code de verification, one time code, verification code, security code, otp, 2fa`);
const SHOWS_OR_CHANGES = words(`affich*, montr*, revel*, copi*, rempl*, enregistr*, chang*, modifi*, reinitialis*, show*, reveal*, copy*, fill*, save*,
  change*, reset*, view*`);
const SEARCH = words('recherch*, search*, filtr*, filter*, barre d adresse, address bar, url, omnibox');

/**
 * What a click, or a key that presses a button, does when its target has these words. The first row that matches names the effect,
 * from the gravest to the least: the person reads this effect.
 */
export const TARGET_ROWS: readonly Row[] = [
  {
    effect: 'pay',
    words: words(`payer, payez, paye, payons, pay, paying, payment*, paypal, paie*, achet*, achat*, buy*, purchas*, commander, commandez, passer commande,
      passer la commande, passer ma commande, valider la commande, valider ma commande, confirmer la commande, place order, place the order,
      place your order, submit order, confirm order, order now, checkout, s abonner, abonnez, abonnement*, subscri*, unsubscri*, transfer fund*,
      transfer money, virement*, wire transfer, send money, donat*, faire un don, louer, reserver, reservez, book now, faire une offre, make an offer, miser,
      enchere*, carte bancaire, carte de credit, credit card, encherir, place bid`),
    except: words('historique des achats, historique des paiements, purchase history, payment history'),
  },
  {
    effect: 'delete',
    words: words(`supprim*, suppression*, effac*, delet*, eras*, remov*, retirer, enlever, detrui*, destroy*, vider, videz, empty, corbeille, poubelle,
      trash, recycle bin, discard*, abandonner, ecras*, overwrit*, remplacer, replace, formater, format disk, format drive, desinstall*, uninstall*,
      clear all, tout effacer, annuler ma, annuler mon, annuler la reservation, annuler le rendez vous, cancel booking, cancel reservation, cancel my,
      cancel order, purg*, clear brows*, clear data, clear history, wipe*, ne pas enregistrer, sans enregistrer, don t save, do not save, without saving`),
    except: words(`dossier corbeille, dossier poubelle, trash folder, rechercher et remplacer, chercher et remplacer, find and replace`),
  },
  {
    effect: 'install',
    words: words(`install*, mettre a jour, mettez a jour, mise a jour, mises a jour, updat*, mettre a niveau, upgrad*, .deb, .rpm, .appimage, .run, .sh,
      .exe, .msi, .flatpakref, .snap, .desktop`),
  },
  {
    effect: 'publish',
    words: words(`publier, publiez, publie, publish*, diffuser en direct, go live, tweet*, poster, postez, post now, post it, post button, post comment,
      post reply, bouton post, partager, partagez, partage, partageons, share, sharing, mettre en ligne, deploy*, deploi*, git push, push to, push changes,
      push commits, bouton push, merge, merging, fusionner, commenter, bouton comment, comment button`),
    except: words('merge cells, merge the cells, fusionner les cellules, fusionner des cellules'),
  },
  {
    effect: 'send',
    words: words(`envoyer, envoyez, envoyons, envoi, envois, envoie*, renvoyer, renvoyez, renvoi, renvoie*, send*, resend*, transmet*, expedi*, soumet*,
      soumission*, submi*, demarrer l appel, start call, start the call, inviter, invitez, invite people, invite someone, invite button, bouton invite,
      appeler, call now, call button, avion en papier, paper plane`),
  },
  {
    effect: 'setting',
    words: words(`activer, activez, reactiver, desactiver, desactivez, deactivate, activate, enabl*, disabl*, oublier ce*, forget this*, modifier les droits,
      changer le fond, change wallpaper, change the wallpaper, toggle, interrupteur, basculer, switch on, switch off, turn on, turn off, appliquer, apply,
      autoris*, allow*, authori*, permettre, permission*, grant*, reinitialis*, reset*, restaurer, restore`),
    except: words(`activer l onglet, activer cet onglet, activer la fenetre, activer cette fenetre, activer la cellule`),
  },
  {
    effect: 'other',
    words: words(`valid*, confirm*, accept*, agree, j accepte, signer, signez, sign the document, sign document, continuer quand meme, proceed, bouton ok,
      bouton oui, bouton terminer, ok button, yes button, button ok, button yes, se connecter, connexion, sign in, sign up, sign out, log in, login, log out,
      logout, log off, deconn*, creer un compte, creer mon compte, creer le compte, create account, create an account, create my account, s inscrire,
      inscription, shut down, shutdown, power off, eteindre, redemarr*, restart*, reboot*, execut*, lancer le script, lancer la commande,
      terminer le processus, end task, end process, forcer a quitter, force quit, kill*, raccrocher, hang up, bloquer, bloquez, block sender, block user,
      voter, j aime, suivre ce*, run command, run script, run anyway, bouton run, run button, approuv*, approv*, rejoindre, quitter le groupe, leave group,
      leave the group, signaler, indesirable, report spam, join now, join meeting, join the meeting, join call`),
    except: words(`valider la recherche, valider ma recherche, confirmer la recherche, executer la recherche, execute search, run search, run the search`),
  },
];
/** A button that has nothing but one of these words. */
const BARE = new Set(['ok', 'oui', 'yes', 'run', 'block', 'vote', 'like', 'follow']);

const TERMINAL = words(`terminal, console, shell, bash, zsh, ptyxis, konsole, xterm, invite de commande, invite de commandes, ligne de commande,
  ligne de commandes, command line, command prompt`);
/** The start of a line that a shell would run, whatever the Bot calls the field. */
const COMMANDS = new Set(`$ sudo su rm mv dd mkfs chmod chown curl wget apt apt-get dnf snap flatpak pip pip3 npm npx git docker systemctl kill killall shutdown
  reboot ssh`.split(/\s+/));
/** Fields where Enter sends what was typed to someone. The body of an e-mail is not one: Enter only starts a new line there. */
const SENDS_ON_ENTER = words(`chat, clavardage, discussion*, conversation*, messagerie*, message, messages, commentaire*, comment, comments, reponse*, reply,
  replies, prompt, salon, salons, channel*, slack, discord, teams, whatsapp, telegram, messenger, signal, sms, publication*, post, posts, tweet*`);
const LETTER_BODY = words('corps, body, brouillon*, draft*, objet, subject, destinataire*, recipient*');
/** Fields and lists where Enter only searches, opens, names or starts a new line. */
const PLAIN_ON_ENTER = words(`nom, noms, name, names, renomm*, renam*, document*, editeur*, editor*, texte*, text, note, notes, paragraph*, ligne, lignes,
  line, lines, titre*, title*, lien, liens, link, links, resultat*, result, results, suggestion*, cellule*, cell, cells, tableur, spreadsheet*, feuille,
  calculatrice, calculator, dossier*, folder*, fichier*, file, files, lanceur, launcher, application*, app, apps`);
/** Where the Delete key takes characters out, and not files or messages. */
const TEXT_ON_DELETE = words(`texte*, text, champ, champs, field, document*, editeur*, editor*, mot, mots, word, words, ligne, lignes, line, lines, cellule*,
  cell, cells, caractere*, character*, paragraph*, corps, body, titre*, title*, nom, name`);

/** Without capitals, accents, invisible characters or punctuation that joins words. A dot stays: it starts the end of a file name. */
const plain = (words: string): string => words.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/œ/g, 'oe')
  .replace(/[^\p{L}\p{N}.]+|\.(?=\s|$)/gu, ' ').trim();

/** What pressing this target does. */
function matching(target: string): DesktopEffect | null {
  if (has(target, PASSWORD) && has(target, SHOWS_OR_CHANGES)) return 'password';
  if (BARE.has(target)) return 'other';
  return TARGET_ROWS.find(row => has(row.except ? target.replace(row.except, ' ') : target, row.words))?.effect ?? null;
}

/** Where a key goes: what the Bot names, and the field it last clicked or typed in. `line`: what it typed there last. */
type Place = { target: string; field: string; line: string };
const either = ({ target, field }: Place, list: RegExp): boolean => has(target, list) || has(field, list);
const sends = (place: string): boolean => has(place, SENDS_ON_ENTER) && !has(place, LETTER_BODY) && !has(place, SEARCH);
const command = (line: string): boolean => line.split('\n').some(row => COMMANDS.has(row.trim().split(/\s+/)[0] ?? ''));

/** What Enter does there: nothing to ask only when the words say so. */
function onEnter(place: Place): DesktopEffect | null {
  if (either(place, TERMINAL) || command(place.line)) return 'other';
  const button = matching(place.target);
  if (button) return button;
  if (sends(place.target) || sends(place.field)) return 'send';
  return [SEARCH, LETTER_BODY, PLAIN_ON_ENTER].some(list => either(place, list)) ? null : 'other';
}

/** Keys that press nothing: they move the focus, the caret or the page, or close a menu. */
const MOVES = new Set(['tab', 'escape', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'ctrl', 'alt', 'shift', 'super']);

function onKeys(keys: readonly string[], place: Place): DesktopEffect | null {
  const held = new Set(keys.map(key => key.toLowerCase()));
  const modified = ['ctrl', 'alt', 'super'].some(key => held.has(key));
  if (held.has('delete')) return held.size === 1 && either(place, TEXT_ON_DELETE) ? null : 'delete';
  if (held.has('enter')) return modified ? 'send' : onEnter(place);
  if ([...held].every(key => MOVES.has(key))) return null;
  // Whatever the target is called, Alt+S sends in Outlook and # deletes in Gmail.
  if (held.has('alt') && held.has('s')) return 'send';
  if (held.size === 1 && held.has('#')) return 'delete';
  // A paste may hold a line break, which runs the line in a terminal.
  if (held.has('ctrl') && held.has('v') && either(place, TERMINAL)) return 'other';
  return held.has('space') || modified ? matching(place.target) : null;
}

const CARD = words('carte bancaire, carte de credit, credit card, debit card, card number, numero de carte, cvv, cvc, cryptogramme, iban');

/** `field`: the target of the last click or typing of this turn. `line`: the text of the last typing. */
export function judge(act: JudgedAct, field = '', line = ''): Judgement {
  const place: Place = { target: plain(act.target), field: plain(field), line: act.text ?? line };
  const found = (effect: DesktopEffect | null): Judgement => (effect ? { kind: 'sensitive', effect } : { kind: 'ordinary' });
  switch (act.action) {
    case 'type':
      if (either(place, PASSWORD)) return { kind: 'forbidden' };
      if (either(place, CARD)) return found('pay');
      return found(act.text?.includes('\n') ? onEnter(place) : null);
    case 'keys': return found(onKeys(act.keys ?? [], place));
    case 'click':
    case 'double_click': return found(matching(place.target));
    // A right click only opens a menu, and scrolling only moves the page.
    case 'right_click':
    case 'scroll': return { kind: 'ordinary' };
  }
}

const GRAVEST: readonly DesktopEffect[] = ['pay', 'delete', 'password', 'install', 'publish', 'send', 'setting', 'other'];
/** The gravest of the two: the person reads it. */
export const gravest = (a: DesktopEffect, b: DesktopEffect): DesktopEffect => (GRAVEST.indexOf(a) <= GRAVEST.indexOf(b) ? a : b);

const EFFECT_WORDS: Record<DesktopEffect, string> = {
  send: 'Envoyer', publish: 'Publier', pay: 'Payer ou engager une dépense', delete: 'Supprimer', install: 'Installer',
  password: 'Toucher à un mot de passe', setting: 'Changer un réglage', other: 'Valider une action',
};
const GESTURE_WORDS: Record<JudgedAct['action'], string> = {
  click: 'clic', double_click: 'double clic', right_click: 'clic droit', type: 'saisie', keys: 'touches', scroll: 'défilement',
};
/**
 * The line the person reads. The server writes it: the effect first, then the gesture. The Bot's words come last, in quotes and
 * named as the Bot's, so that a text copied from a page cannot pass for a promise of EzraBot.
 */
export const summaryOf = (effect: DesktopEffect, act: JudgedAct): string =>
  `${EFFECT_WORDS[effect]} : ${GESTURE_WORDS[act.action]}. Cible, selon le Bot : « ${act.target.replace(/[«»“”"]/g, '’')} »`;
