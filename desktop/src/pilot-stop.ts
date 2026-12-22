/** Why a session of the pilot ends or never starts, and what the person reads then. docs/desktop.md#agir-sur-mon-bureau */
import type { StopKind } from './driver-lease';
import type { PilotEndReason } from './pilot-helper';

export type IndicatorStop = 'user' | 'indicator-closed' | 'indicator-failed';

/** With the person's stops of driver-lease.ts, and `held`: the person has the hand on the PC, so no session starts. */
export type PilotStop =
  | PilotEndReason | IndicatorStop | StopKind
  | 'helper-exit' | 'timeout' | 'no-indicator' | 'server-lost' | 'suspend' | 'held';

/** Only GNOME on Wayland gives the RemoteDesktop portal with its own indicator and stop in the top bar. */
export function pilotUnsupported(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): PilotStop | null {
  const gnome = (env.XDG_CURRENT_DESKTOP ?? '').split(':').includes('GNOME');
  return platform === 'linux' && env.XDG_SESSION_TYPE === 'wayland' && gnome ? null : 'not-gnome-wayland';
}

const ENDED_MESSAGES: Partial<Record<PilotStop, string>> = {
  'human': 'Vous avez bougé la souris : le Bot s’est arrêté. Rien n’a été rejoué.',
  'refused': 'GNOME a refusé le contrôle. Aucun geste n’a été fait.',
  'cancelled': 'Contrôle annulé dans GNOME. Aucun geste n’a été fait.',
  'no-control': 'GNOME n’a pas autorisé le clavier et la souris. Aucun geste n’a été fait.',
  'invalid-source': 'GNOME n’a pas renvoyé un seul écran. Le contrôle est refusé : aucun geste n’a été fait.',
  'locked': 'Le Bot s’est arrêté au verrouillage de l’écran.',
  'suspend': 'Le Bot s’est arrêté à la mise en veille.',
  'stream-ended': 'L’image de l’écran n’arrive plus : le Bot s’est arrêté.',
  'no-frame': 'L’écran choisi n’a envoyé aucune image : le Bot s’est arrêté.',
  'gnome-lost': 'GNOME Shell ne répond plus : le Bot s’est arrêté.',
  'server-lost': 'Le serveur d’EzraBot s’est arrêté : le Bot a cessé d’agir.',
  'missing-dependency': 'Réinstallez le paquet EzraBot : il demande python3-gi, python3-pil et libpipewire-0.3-0.',
  'not-gnome-wayland': 'Agir sur le bureau demande une session GNOME sous Wayland.',
  'missing-portal': 'Les portails de contrôle à distance de GNOME sont absents ou trop anciens.',
  'no-monitor-source': 'Le portail de GNOME ne propose pas le partage d’un écran.',
  'no-pointer-metadata': 'Le portail de GNOME ne donne pas la position du pointeur : le Bot ne pourrait pas voir votre main. Le contrôle est refusé.',
  'no-independent-stop': 'GNOME ne peut pas arrêter ce contrôle de son côté. Le contrôle est refusé.',
  'no-indicator': 'La fenêtre « Le Bot agit » ne peut pas s’ouvrir. Le contrôle est refusé.',
  'indicator-failed': 'La fenêtre « Le Bot agit » ne répond plus : le Bot s’est arrêté.',
  'portal-error': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'helper-exit': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'protocol': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'timeout': 'Le pilote du bureau ne répond plus : le Bot s’est arrêté.',
  'held': 'Vous avez repris la main sur le PC. Choisissez « Rendre la main au Bot » dans le widget pour qu’il agisse de nouveau.',
};

/** What the person reads when the Bot stops without their asking. Their own stop says nothing more. */
export function pilotEndedMessage(reason: PilotStop): string | null {
  return ENDED_MESSAGES[reason] ?? null;
}
