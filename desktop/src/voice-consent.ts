// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * Whether the microphone may listen for a stop while the Bot acts. `given`: the person opened it with « Dicter » in this
 * mode, and it really opened. `lost`: it was given, and the engine or the microphone failed while the Bot acted.
 */
export type VoiceConsent = 'none' | 'given' | 'lost';

/** `cut`: « Terminer », « Couper le micro » or the end of the mode, in any state of the microphone. */
export type ConsentEvent = 'dictated' | 'cut' | 'setting-off' | 'pilot-ended' | 'failed';

/** Every transition of the consent. */
export function nextConsent(consent: VoiceConsent, event: ConsentEvent, now: { dictating: boolean; acting: boolean }): VoiceConsent {
  switch (event) {
    case 'dictated': return 'given';
    case 'cut':
    case 'setting-off': return 'none';
    // Who still dictates holds the microphone open: the next session of the pilot needs no second « Dicter ».
    case 'pilot-ended': return consent === 'given' && now.dictating ? 'given' : 'none';
    case 'failed': return consent !== 'none' && now.acting ? 'lost' : 'none';
  }
}
