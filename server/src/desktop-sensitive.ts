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
 * Where the keys of the Bot go, as far as the server knows: every name the Bot gave that place since its last click, and the line it
 * wrote there. `sure`: nothing since could move the focus. A name no longer sure can still add a question. It takes none away.
 * `away`: Tab left that place and nobody said for where. The next place the Bot names is then another one.
 * `behind`: the places before the last clicks, when none of these clicks was in a field: a menu or a toolbar gives the keyboard back.
 */
export type Focus = { names: readonly string[]; line: string; sure: boolean; away?: boolean; behind?: readonly string[] };
export const NOWHERE: Focus = { names: [], line: '', sure: false };
/** `effects`: all those the words find, none for an ordinary gesture. `forbidden`: writing a password, whoever agrees. */
export type Judgement = { forbidden: boolean; effects: readonly DesktopEffect[] };

/** Words and phrases, separated by commas. A star at the end takes every ending: `supprim*` is also « supprimée ». */
function words(list: string): RegExp {
  const forms = list.split(',').map(form => form.trim()).map(form => {
    // The end of a file name starts with its dot, which may follow a space: « outil (1).deb ».
    const start = form.startsWith('.') ? `\\${form}` : `\\b${form}`;
    return start.endsWith('*') ? `${start.slice(0, -1)}\\w*` : `${start}\\b`;
  });
  return new RegExp(`(?:${forms.join('|')})`, 'g');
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

const CARD = words('carte bancaire, carte de credit, credit card, debit card, card number, numero de carte, cvv, cvc, cryptogramme, iban');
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
  cellule*, cell, cells, caractere*, character*, paragraph*, corps, body, titre*, title*, nom, name, objet, subject`);

/** What the Delete key would throw away, unless the target starts with the text inside or around it: « corps du courriel ». */
const THINGS = words('fichier*, file, files, dossier*, folder*, documents, courriel*, email*, mail, mails, message*, photo*, image*, icone*, icon*');
const TEXT_FIRST = words(`champ, zone, corps, texte, mot, mots, ligne, lignes, cellule, caractere, paragraphe, titre, nom, barre, recherch*, search, text, word,
  words, line, lines, cell, body`);
/** The end of a file name, also after a parenthesis: « document (1).pdf ». A version number is not one. */
const FILE_NAME = /\.(?!\d+\b)\w/;
/** Whether the keyboard is in a text, as far as this name says. */
function isText(place: string): boolean {
  if (FILE_NAME.test(place) || !(has(place, TEXT_ON_DELETE) || has(place, SEARCH))) return false;
  const [first = ''] = place.replace(/^(?:le|la|the) /, '').split(' ');
  return has(first, TEXT_FIRST) || place.endsWith(' field') || place.endsWith(' body') || !has(place, THINGS);
}

/** Without capitals, accents, invisible characters or punctuation that joins words. A dot stays: it starts the end of a file name. */
const plain = (words: string): string => words.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/œ/g, 'oe')
  .replace(/[^\p{L}\p{N}.]+|\.(?=[\s.]|$)/gu, ' ').trim();

/** A target that names the key, or whatever has the focus, and not the place: what the server knows of the focus then says where it goes. */
const NO_PLACE = words(`touche*, key, keys, clavier, keyboard, barre d espace, space bar, spacebar, presser, press, appuyer, sur, la, le, l, the, un, une,
  de, du, d, entree, enter, suppr, espace, space, tab, tabulation, barre, bar, shift, maj, ctrl, control, alt, super, echap, escape, esc, backtab,
  majuscule, fleche, arrow,
  champ, field, zone, saisie, input, box, bouton, button, element, controle,
  actif, active, activee, focus, focused, courant, courante, current, selectionne, selectionnee, selected, ici, here`);
/** Names of keys that are also the names of buttons. */
const KEY_OR_BUTTON = words(`supprimer, delete, retour, return, arriere, inverse*, suivant, suivante, precedent, precedente, next, previous, back, premier,
  premiere, deuxieme, second, seconde, haut, bas, gauche, droite, up, down, left, right`);
const KEY = words('touche*, key, keys, clavier, keyboard, presser, press, appuyer, tab, tabulation, backtab');
const HAS_SUCH_NAME = ['delete', 'enter', 'backspace', 'up', 'down', 'left', 'right'];
/** Whether this names a place. « Supprimer » with the Delete key names the key; with Tab, it names a button. */
export function namesPlace({ target: named, keys = [] }: Pick<JudgedAct, 'target' | 'keys'>): boolean {
  const target = plain(named);
  const theKey = has(target, KEY) || (!has(target, BUTTON) && keys.some(key => HAS_SUCH_NAME.includes(key)));
  return (theKey ? target.replace(KEY_OR_BUTTON, ' ') : target).replace(NO_PLACE, ' ').trim() !== '';
}

/** What pressing this target does: every row whose words are there. */
function matching(target: string): DesktopEffect[] {
  const found = TARGET_ROWS.filter(row => has(row.except ? target.replace(row.except, ' ') : target, row.words)).map(row => row.effect);
  const bare = BARE.get(target.replace(BUTTON, ' ').trim());
  if (bare) found.push(bare);
  if (has(target, PASSWORD) && has(target, SHOWS_OR_CHANGES)) found.push('password');
  return found;
}

/**
 * Where a key goes. `target` and `names` can both add a question. Only `there` can say that none is needed: what the Bot names now, or
 * the known place when the Bot names nothing but the key and the focus did not move. Empty: nobody knows what has the focus.
 */
type Place = { target: string; names: readonly string[]; there: string; line: string };
function placeOf(act: JudgedAct, focus: Focus): Place {
  const target = plain(act.target);
  const elsewhere = namesPlace(act);
  // The keyboard may still be in the field behind a menu or a toolbar, unless the Bot writes where it just clicked.
  const drafts = act.text !== undefined && !act.text.includes('\n');
  const behind = drafts && elsewhere && focus.sure && focus.names.some(name => sameName(name, act.target)) ? [] : focus.behind ?? [];
  const names = focus.away && elsewhere ? [] : [...focus.names, ...behind].map(plain);
  const known = focus.sure ? focus.names.map(plain).join(' ') : '';
  return { target, names, there: elsewhere ? target : known, line: focus.line + (act.text ?? '') };
}
const either = ({ target, names }: Place, list: RegExp): boolean => [target, ...names].some(name => has(name, list));
const sends = (place: string): boolean => has(place, SENDS_ON_ENTER) && !has(place, LETTER_BODY) && !has(place, SEARCH);
const command = (line: string): boolean => line.split('\n').some(row => COMMANDS.has(row.trim().split(/\s+/)[0] ?? ''));
/** A search or a document, then its title: « document Installation », « Rechercher dans la corbeille ». The title presses nothing. */
const TITLED = [
  /^(?:champ|zone|barre) (?:de |du |d )?(?:recherche|search)\b/, /^(?:recherche|rechercher|search) (?:dans|in)\b/, /^(?:document|corps|body)\b/,
];
/** The only words of a title that count for nothing. Any other word, such as a verb, still counts: « Document : supprimer ». */
const TITLES = words(`installation*, corbeille, poubelle, trash, supprimes, supprimees, deleted, achats, paiements, abonnements, purchases, payments,
  subscriptions, inscription, inscriptions, connexion, connexions, publication, publications, partages, partagees, shared, mises a jour`);
const untitled = (name: string): string => (TITLED.some(title => title.test(name)) && !FILE_NAME.test(name) ? name.replace(TITLES, ' ') : name);
/** What pressing whatever has the focus does: Tab may have named the button before the key is called « touche Espace ». */
const matchingThere = ({ target, names }: Place): DesktopEffect[] => [target, ...names].map(untitled).flatMap(matching);

/** What Enter does there: nothing to ask only when the words say so. */
function onEnter(place: Place): DesktopEffect[] {
  const found = matchingThere(place);
  if (either(place, TERMINAL) || command(place.line)) found.push('other');
  if ([place.target, ...place.names].some(sends)) found.push('send');
  if (found.length || [SEARCH, LETTER_BODY, PLAIN_ON_ENTER].some(list => has(place.there, list))) return found;
  return ['other'];
}

/** The keys held together in one press. */
type Press = readonly string[];
const CHARACTER_KEYS: Readonly<Record<string, string>> = { '\n': 'enter', ' ': 'space' };
const MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'super']);
const COMMANDING = ['ctrl', 'alt', 'super'];
const isModified = (press: Press): boolean => press.some(key => COMMANDING.includes(key));

/** One press in one form: Shift+a is A, Alt+P is Alt+p, Shift+Espace is Espace, and Ctrl+M or Ctrl+J is Enter, as a terminal reads it. */
function pressOf(keys: readonly string[]): Press {
  const shift = keys.includes('shift');
  const bare = keys.filter(key => key !== 'shift');
  const [only] = bare;
  if (bare.length === 1 && only !== undefined && shift) {
    if (only === 'enter' || only === 'space') return [only];
    if (/^\p{L}$/u.test(only)) return [only.toUpperCase()];
  }
  if (!isModified(keys)) return [...keys].sort((a, b) => a.localeCompare(b));
  const lower = keys.map(key => key.toLowerCase());
  if (bare.length === 2 && lower.includes('ctrl') && (lower.includes('m') || lower.includes('j'))) return ['enter'];
  return lower.sort((a, b) => a.localeCompare(b));
}
/** The presses of a gesture: a text presses one key for each character. */
export function pressesOf({ keys, text }: Pick<JudgedAct, 'keys' | 'text'>): Press[] {
  if (text !== undefined) return [...text].map(character => [CHARACTER_KEYS[character] ?? character]);
  return keys?.length ? [pressOf(keys)] : [];
}

/** Keys that press nothing: they move the focus, the caret or the page, or close a menu. */
const MOVES = new Set(['tab', 'escape', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown']);
/** Paste, and the undo and redo that put a text back. */
const PUTS_BACK = new Set(['v', 'y', 'z']);
const isCharacter = (key: string): boolean => key === 'space' || [...key].length === 1;

/** Whether this press puts a character in a field. Ctrl+Alt writes the third sign of a key on some keyboards. */
function writes(press: Press): boolean {
  const characters = press.filter(isCharacter);
  if (!isModified(press) || (press.includes('ctrl') && press.includes('alt'))) return characters.length > 0;
  return !press.includes('alt') && characters.some(key => PUTS_BACK.has(key));
}
export const writesText = (act: JudgedAct): boolean => pressesOf(act).some(writes);

/** Whether this press may give the keyboard to another place than the one the Bot last clicked. */
const movesFocus = (press: Press): boolean => isModified(press) || press.some(key => MOVES.has(key) || key === 'enter');
/** Shortcuts that give the keyboard to the address bar, a new tab, a new window or the search in the page. */
const OPENS = new Set(['l', 't', 'n', 'f']);
/** Whether this press leaves the place for another one: what the Bot names with it is where it goes. */
const leaves = (press: Press): boolean => press.includes('tab') || (press.length === 2 && press.includes('ctrl') && press.some(key => OPENS.has(key)));
/** Where Enter starts a new line and the keyboard stays. */
const EDITOR = words('document*, editeur*, editor*, paragraph*, corps, body, brouillon*, draft*');

const PASTE = words('coller, paste');
const FIELD = words(`champ, champs, field, zone de texte, zone de saisie, text box, barre d adresse, barre de recherche, address bar, search box, nom, prenom,
  name, identifiant, username, utilisateur, cellule, cell, case, checkbox, note, notes, adresse, address, courriel, email, ville, city, code postal,
  telephone, phone,
  numero, number, description, motif, titre du, titre de`);
/** What a menu or a toolbar does: « Copier l’adresse du lien », « Match case ». */
const DOES = words(`copy, cut, match, select, find, open, save, show, insert, undo, redo, view, go, reply, send, delete, clear, attach, export, print, edit,
  add, pin, quote, translate, transfer, archive, format, close, hide, download, upload, import, reorder, sort, group, deliver, answer, duplicate, lock,
  make, ship, bill, use, leave, mute, unlink, keep, change, update, remove, rename, move, share, sync, verify, reset, set, manage, block, call, forward,
  copier, couper, ajouter, inserer, modifier, supprimer, effacer, afficher, masquer, ouvrir, partager, envoyer, transferer, enregistrer, renommer, changer,
  deplacer, selectionner, traduire, repondre, reduire, mettre, rendre, joindre, prendre, reprendre, atteindre, citer, inscrire`);
/** Any other French verb, seen by the little word after it: « Fermer le terminal », and not « Server address ». */
const VERB = /(?:er|ir|re)$/;
const AFTER_VERB = words(`l, la, le, les, un, une, des, ce, cet, cette, ces, mon, ma, mes, ton, ta, tes, son, sa, ses, notre, nos, votre, vos, tout, tous,
  toute, toutes, a, au, aux, par, en, sur, vers, dans`);
/** What invites to write in a field. */
const INVITES = words('saisir, entrer, ecrire, rediger, taper, remplir, chercher, rechercher, filtrer, enter, type, write');
const PLACES = [FIELD, SEARCH, TERMINAL, PASSWORD, CARD, EDITOR, LETTER_BODY, SENDS_ON_ENTER];
/** What a menu or a toolbar does with a place, which is not that place. « Choisir un mot de passe » is one: in doubt, a secret is kept. */
const does = (place: string): boolean => {
  const [first = '', second = ''] = place.split(' ');
  if (has(first, DOES)) return true;
  return VERB.test(first) && has(second, AFTER_VERB) && !has(first, INVITES) && !has(place, PASSWORD) && !has(place, CARD);
};
/** A place that may have the keyboard: a menu clicked next does not make the server forget it. */
const mayHoldKeys = (target: string): boolean => {
  const place = plain(target);
  return !has(place, BUTTON) && !has(place, PASTE) && !does(place) && PLACES.some(list => has(place, list));
};
const BEFORE_NAME = words(`le, la, l, votre, vos, mon, ma, nouveau, nouvel, nouvelle, ancien, ancienne, premier, premiere, dernier, derniere, the, your, my,
  new`);
const ENGLISH_FIELD = words('name, username, address, email, password, passcode, number, phone, city, field, box, body');
/** On or off, or a state: « Document visible par tous ». */
const STATE = words(`visible*, accessible*, public, publics, publique, publiques, prive*, private, partage, partages, partagee, partagees, shared, ouvert*,
  definitif*, par`);
/**
 * A click there surely gives the keyboard to that place. The name says so by its first word in French, by its last one in English. For any
 * other name the field before may still have the keyboard: a question too many costs less than a secret in the wrong place.
 */
function takesFocus(target: string): boolean {
  if (!mayHoldKeys(target)) return false;
  const said = plain(target).split(' ');
  const place = said.slice(said.findIndex(word => !has(word, BEFORE_NAME))).join(' ');
  if (has(place, STATE)) return false;
  return [...PLACES, INVITES].some(list => place.search(list) === 0) || has(place.split(' ').at(-1) ?? '', ENGLISH_FIELD);
}
/** A field by its own name, whatever is in it. Any other place is one once the Bot wrote there: a switch says « Document » too. */
export const isCalledField = (target: string): boolean => /^(?:champ|zone|barre|field) /.test(plain(target));

/** The line the Bot wrote, once these keys went down. */
function lineAfter(line: string, presses: readonly Press[]): string {
  return presses.reduce((written, press) => {
    const [key = ''] = press;
    if (key === 'enter') return '';
    if (key === 'backspace') return written.slice(0, -1);
    if (press.length > 1 || !isCharacter(key)) return written;
    return key === 'space' ? `${written} ` : written + key;
  }, line);
}
/** Tab goes where the Bot says. Without a new name, it still left the place. A terminal keeps the keyboard: Tab ends a word there. */
function afterLeaving(focus: Focus, act: JudgedAct): Focus {
  const around = [...focus.names, ...(focus.behind ?? [])];
  if (!act.keys?.includes('alt') && around.some(name => has(plain(name), TERMINAL))) return { ...focus, sure: false };
  // Shift+Tab after Tab may come back to the place it left.
  if (!namesPlace(act)) return { ...focus, sure: false, away: !(focus.away && act.keys?.includes('shift')) };
  // The same name again: the same place, or one beside it that is called the same. What is known of it holds.
  if (!focus.away && focus.names.includes(act.target)) return { ...focus, sure: false };
  return { names: [act.target], line: focus.line, sure: true };
}
/** The other keys do not say where they go: a new name joins the ones known, unless Tab left them. */
function afterKeys(focus: Focus, act: JudgedAct): Focus {
  const presses = pressesOf(act);
  if (presses.some(leaves)) return afterLeaving(focus, act);
  const line = lineAfter(focus.line, presses);
  const named = namesPlace(act);
  const moved = (names: readonly string[]): boolean => {
    const edits = names.some(name => has(plain(name), EDITOR)) && !names.some(name => sends(plain(name)));
    return presses.some(press => movesFocus(press) && !(edits && press[0] === 'enter'));
  };
  if (named && (focus.away || focus.names.length === 0)) return { names: [act.target], line, sure: presses.some(writes) && !moved([act.target]) };
  const names = named && !focus.names.includes(act.target) ? [...focus.names, act.target] : focus.names;
  return { ...focus, names, line, sure: focus.sure && !moved(names) };
}
function afterClick(focus: Focus, target: string): Focus {
  // « Coller » writes in the field and gives it back.
  if (has(plain(target), PASTE)) return { ...focus, sure: false };
  if (takesFocus(target)) return { names: [target], line: '', sure: true };
  const behind = [...focus.names, ...(focus.behind ?? [])].filter(mayHoldKeys);
  return { names: [target], line: focus.line, sure: true, ...(behind.length ? { behind } : {}) };
}
/** What the server knows of the focus once this gesture left. */
export function focusAfter(focus: Focus, act: JudgedAct): Focus {
  switch (act.action) {
    case 'click':
    case 'double_click': return afterClick(focus, act.target);
    // Its menu is about the place clicked, which may be the one known, under another name.
    case 'right_click': return { ...focus, names: [...focus.names, ...(namesPlace(act) ? [act.target] : [])], sure: false };
    case 'type':
    case 'keys': return afterKeys(focus, act);
    case 'scroll': return focus;
  }
}

/** A key held with Ctrl, Alt or Super that does more than move: it may run what the target says. */
const isShortcut = (press: Press): boolean => isModified(press) && press.some(key => !MOVES.has(key) && !MODIFIERS.has(key));

/** The sign that deletes in Gmail. Shift with a digit writes it on some keyboards. */
const isHash = (press: Press): boolean => press.includes('#') || (press.includes('shift') && press.some(key => /^\d$/.test(key)));

/** Alt with a letter presses the button or opens the menu that has this letter: the screen says which one, the words do not. */
const isAccessKey = (press: Press): boolean => press.includes('alt') && !press.includes('ctrl') && !press.includes('super')
  && press.some(key => /^\p{L}$/u.test(key));
function onShortcut(press: Press, place: Place): DesktopEffect[] {
  // Whatever the target is called, Alt+S sends in Outlook.
  if (press.includes('alt') && press.includes('s')) return ['send'];
  // A paste may hold a line break, which runs the line in a terminal. Ctrl+O runs it too.
  if (press.includes('ctrl') && (press.includes('v') || press.includes('o')) && either(place, TERMINAL)) return ['other'];
  const found = isShortcut(press) ? matching(place.target) : [];
  return found.length || !isAccessKey(press) ? found : ['other'];
}
/** What the space bar presses as a click would: the words of its name are then enough. */
const PRESSED = words('bouton, button, case, checkbox, lecteur, player, video, lecture, pause, play');
/** A space of a longer text goes in its field. Alone, or on anything else, it presses what has the focus. */
function onSpace(place: Place, alone: boolean, inText: boolean): DesktopEffect[] {
  if (inText && !alone) return [];
  const found = matchingThere(place);
  return found.length || inText || has(place.there, PRESSED) || (!alone && place.there !== '') ? found : ['other'];
}

/** `alone`: the gesture is this one press. */
function onPress(press: Press, place: Place, alone: boolean): DesktopEffect[] {
  const inText = isText(place.there);
  if (press.includes('delete')) return press.length === 1 && inText ? [] : ['delete'];
  if (press.includes('enter')) return isModified(press) ? ['send'] : onEnter(place);
  if (isModified(press)) return onShortcut(press, place);
  // # deletes in Gmail, unless it is one sign of a text for a field.
  if (isHash(press) && (alone || !inText)) return ['delete'];
  return press.includes('space') ? onSpace(place, alone, inText) : [];
}

/** « Coller » in a menu writes in the field that had the focus, as Ctrl+V does. */
function onPaste(place: Place): Judgement {
  const effects: DesktopEffect[] = [];
  if (either(place, CARD)) effects.push('pay');
  if (either(place, TERMINAL)) effects.push('other');
  return { forbidden: either(place, PASSWORD), effects };
}
const PRESSES = new Set(['enter', 'space']);

export function judge(act: JudgedAct, focus: Focus = NOWHERE): Judgement {
  // A right click only opens a menu, and scrolling only moves the page.
  if (act.action === 'right_click' || act.action === 'scroll') return { forbidden: false, effects: [] };
  // The text joins the line already there: a command may come in two parts.
  const place = placeOf(act, focus);
  const clicks = act.action === 'click' || act.action === 'double_click';
  const presses = pressesOf(act);
  const pastes = clicks || (presses.length === 1 && presses[0]?.length === 1 && PRESSES.has(presses[0][0] ?? ''));
  const pasting = has(place.there || place.target, PASTE) || (!clicks && !namesPlace(act) && either(place, PASTE));
  const pasted = pastes && pasting ? onPaste(place) : { forbidden: false, effects: [] };
  if (clicks) return { forbidden: pasted.forbidden, effects: [...matching(place.target), ...pasted.effects] };
  const writing = presses.some(writes);
  const found = [...pasted.effects, ...presses.flatMap(press => onPress(press, place, presses.length === 1))];
  if (writing && either(place, CARD)) found.push('pay');
  return { forbidden: pasted.forbidden || (writing && either(place, PASSWORD)), effects: [...new Set(found)] };
}
/** Whether two targets have the same words, but for what they say they are: « bouton », « case ». */
const KIND = words('bouton, button, case, checkbox, lien, link, onglet, icone, icon, interrupteur, option, le, la, les, the');
export const sameWords = (a: string, b: string): boolean => plain(a) === plain(b);
export const sameName = (a: string, b: string): boolean => {
  const [first, second] = [a, b].map(name => plain(name).replace(KIND, ' ').replace(/ +/g, ' ').trim());
  return first !== '' && first === second;
};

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
