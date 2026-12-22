// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * Whether the microphone may listen for a stop while the Bot acts. `given`: the person opened it in this mode, with a
 * « Dicter » pressed while the pilot was idle, and it really opened. The Bot can click « Dicter » too, but only while it
 * acts: that press never gives anything. `lost`: the person's voice could stop the Bot, and the engine or the microphone failed.
 */
export type VoiceConsent = 'none' | 'given' | 'lost';

/**
 * `dictated`: the microphone opened for a dictation. `cut`: « Terminer », « Couper le micro » or the end of the mode, in any
 * state of the microphone. `pilot-ended`: a session of the pilot is over, even one that GNOME never let act.
 */
export type ConsentEvent = 'dictated' | 'cut' | 'setting-off' | 'pilot-ended' | 'failed';

/** `lasting`: the dictation that runs began while the pilot was idle. */
export type ConsentContext = { dictating: boolean; lasting: boolean; acting: boolean };

/** Every transition of the consent. */
export function nextConsent(consent: VoiceConsent, event: ConsentEvent, now: ConsentContext): VoiceConsent {
  switch (event) {
    case 'dictated':
      if (now.lasting) return 'given';
      return consent === 'lost' ? 'none' : consent;
    case 'cut':
    case 'setting-off': return 'none';
    // Who still dictates since before this session holds the microphone open: the next one needs no second « Dicter ».
    case 'pilot-ended': return consent === 'given' && now.lasting ? 'given' : 'none';
    case 'failed': return now.acting && (now.dictating || consent !== 'none') ? 'lost' : 'none';
  }
}
