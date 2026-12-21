import { isAutomaticTrigger } from './generated/protocol';
import type { MobileSnapshot } from './generated/mobile-protocol';

export type MobileProfile = NonNullable<MobileSnapshot['profile']>;
export type ProfilePhoto = NonNullable<MobileProfile['photo']>;
type Trigger = MobileSnapshot['messages'][number]['trigger'];
export type MessageAuthor = { label: string; showPhoto: boolean; voice: boolean };

const SYSTEM_LABELS = { routine: 'Routine', event: 'Événement', checkin: 'Bilan' } as const;

/** Who asked a user message: a room, the person of the profile, or the routine, event or check-in that asked for them. */
export function userMessageAuthor(message: { trigger?: Trigger }, profile: MobileSnapshot['profile'], room = false): MessageAuthor {
  if (room) return { label: 'Salon', showPhoto: false, voice: false };
  const trigger = message.trigger;
  if (trigger && trigger.kind !== 'voice' && isAutomaticTrigger(trigger)) return { label: SYSTEM_LABELS[trigger.kind], showPhoto: false, voice: false };
  return { label: profile?.name ?? 'Vous', showPhoto: Boolean(profile?.photo), voice: trigger?.kind === 'voice' };
}

export function photoDataUrl(mediaType: string, bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return `data:${mediaType};base64,${btoa(binary)}`;
}
