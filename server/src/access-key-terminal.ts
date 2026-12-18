import { lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeReference, pendingAccessKeys, validatePendingAccessKey } from './devices.js';

export type Terminal = { ask(question: string): Promise<string>; print(line: string): void };

/** Why the terminal refuses a database path, or null when it is the owner's own `devices.sqlite`. */
export function refuseDatabase(path: string, uid = process.getuid?.()): string | null {
  if (!isAbsolute(path) || basename(path) !== 'devices.sqlite') return 'Donnez le chemin absolu de devices.sqlite, dans le dossier de données de Mino.';
  let file, folder;
  try {
    file = lstatSync(path);
    folder = lstatSync(dirname(path));
  } catch {
    return `${path} n’existe pas. L’outil ne crée aucune base.`;
  }
  if (!file.isFile() || file.isSymbolicLink()) return `${path} n’est pas un fichier ordinaire.`;
  if (!folder.isDirectory()) return `${dirname(path)} n’est pas un dossier.`;
  if (uid !== undefined && (file.uid !== uid || folder.uid !== uid)) return 'Ce fichier ou son dossier appartient à un autre compte.';
  if ((file.mode & 0o077) !== 0 || (folder.mode & 0o022) !== 0) return 'D’autres comptes peuvent lire ce fichier ou modifier son dossier. Vérifiez le chemin.';
  return null;
}

const time = (iso: string) => new Date(iso).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Validates one access key that waits in `path`, after the owner reads the device and its reference and types that
 * reference again. One conditional statement changes the key, only if it still waits, in time, for an active device.
 * Returns the exit code.
 */
export async function validateFromTerminal(path: string, terminal: Terminal, now = Date.now): Promise<0 | 1 | 2> {
  const refusal = refuseDatabase(path);
  if (refusal) { terminal.print(refusal); return 2; }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_keys'").get()) {
      terminal.print('Cette base ne contient aucune clé d’accès. Mettez Mino à jour, puis créez la clé depuis le téléphone.');
      return 1;
    }
    const pending = pendingAccessKeys(db, now()).map(key => ({
      ...key, deviceName: key.deviceName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '),
    }));
    if (pending.length === 0) { terminal.print('Aucune clé d’accès n’attend de validation. Rien n’a changé.'); return 1; }
    terminal.print('Clés d’accès en attente :');
    pending.forEach((key, index) => {
      terminal.print(`  ${index + 1}. Téléphone « ${key.deviceName} » (${key.deviceId})`);
      terminal.print(`     Référence ${key.reference} · adresse ${key.origin} · demandée le ${time(key.createdAt)} · expire le ${time(key.expiresAt)}`);
    });
    let chosen = pending[0]!;
    if (pending.length > 1) {
      const answer = (await terminal.ask('Numéro du téléphone à valider (vide pour annuler) : ')).trim();
      const index = /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
      if (!pending[index]) { terminal.print('Aucun téléphone choisi. Rien n’a changé.'); return 1; }
      chosen = pending[index];
    }
    terminal.print(`Comparez avec l’écran « Votre PC » du téléphone « ${chosen.deviceName} ». Il doit afficher ${chosen.reference}.`);
    const typed = normalizeReference(await terminal.ask('Si c’est le cas, retapez cette référence pour valider (vide pour annuler) : '));
    if (typed !== chosen.reference) { terminal.print('La référence ne correspond pas. Rien n’a changé.'); return 1; }
    if (!validatePendingAccessKey(db, chosen.deviceId, typed, now())) {
      terminal.print('Cette demande n’est plus valable : délai passé, clé retirée ou téléphone révoqué. Rien n’a changé.');
      return 1;
    }
    terminal.print(`Clé d’accès validée pour « ${chosen.deviceName} ». Chaque prise de main se confirme sur ce téléphone.`);
    return 0;
  } finally {
    db.close();
  }
}
