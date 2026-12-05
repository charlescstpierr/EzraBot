import { useCallback, useEffect, useRef, useState } from "react";

/** The part of the Web Speech API that dictation uses. */
export type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionConstructor = new () => Recognition;
declare global {
  interface Window {
    /** Replaces the browser recognition, for tests and for a configured adapter. */
    __minoSpeechRecognition?: RecognitionConstructor;
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  }
}

export const UNSUPPORTED =
  "La dictée vocale n’est pas disponible dans ce navigateur. Écrivez votre message au clavier.";
const ERRORS: Record<string, string> = {
  "not-allowed":
    "Le micro est refusé. Autorisez-le dans le navigateur pour dicter, ou écrivez votre message au clavier.",
  "service-not-allowed":
    "La reconnaissance vocale est refusée par le navigateur. Écrivez votre message au clavier.",
  "audio-capture": "Aucun micro n’est disponible. Vérifiez son branchement.",
  network:
    "Le service de reconnaissance vocale est injoignable. Le texte déjà dicté reste dans le message.",
  "no-speech": "Aucune parole entendue. La dictée est arrêtée.",
  "language-not-supported":
    "Le français n’est pas pris en charge par la reconnaissance vocale de ce navigateur.",
};

const recognitionOf = (): RecognitionConstructor | null =>
  window.__minoSpeechRecognition ??
  window.SpeechRecognition ??
  window.webkitSpeechRecognition ??
  null;

/** `started`: the recognizer listens, so a permission prompt is over and a window blur means the person left. */
type Session = { recognition: Recognition; open: boolean; started: boolean };

/** Names the speech provider in the control and its status: the browser's own recognition, no EzraBot server. */
export const PROVIDER = "Dictée vocale du navigateur (Web Speech)";

/** A closed session hears nothing more: a late result, error or end of an old recognizer never reaches the draft. */
function detach(own: Session) {
  own.open = false;
  const r = own.recognition;
  r.onstart = r.onresult = r.onerror = r.onend = null;
}

/**
 * Dictation on explicit request only: the microphone opens on `start` and closes on `stop`, `cancel`, an error, a
 * hidden page, a window blur or unmount. Final words go to `append`; the interim transcript stays apart, so it is
 * never sent. Once closed, a session ignores every late callback, so words heard after Stop never change a draft.
 * Closing the microphone touches nothing else: no send, no cancel.
 */
export function useDictation(options: {
  append(words: string): void;
  fail(message: string): void;
}) {
  const handlers = useRef(options);
  handlers.current = options;
  const session = useRef<Session | null>(null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [announce, setAnnounce] = useState("");

  /** `how` null: the recognizer has already ended, so only this page lets go of it. */
  const shut = useCallback((own: Session, how: "stop" | "abort" | null) => {
    detach(own);
    if (session.current === own) {
      session.current = null;
      setListening(false);
      setInterim("");
    }
    if (how === null) return;
    try {
      own.recognition[how]();
    } catch {
      // The microphone is already closed or the recognizer is broken: the session is detached either way.
    }
  }, []);
  const close = useCallback(
    (how: "stop" | "abort") => {
      if (session.current) shut(session.current, how);
    },
    [shut],
  );
  const stop = useCallback(() => {
    if (!session.current) return;
    close("stop");
    setAnnounce("Dictée arrêtée. Relisez le texte avant de l’envoyer.");
  }, [close]);
  const cancel = useCallback(() => {
    close("abort");
    setAnnounce("");
  }, [close]);

  function start() {
    if (session.current) return;
    const Constructor = recognitionOf();
    let recognition: Recognition;
    try {
      if (!Constructor) return handlers.current.fail(UNSUPPORTED);
      recognition = new Constructor();
    } catch {
      return handlers.current.fail(UNSUPPORTED);
    }
    const own: Session = { recognition, open: true, started: false };
    recognition.lang = "fr-FR";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      own.started = true;
      if (own.open && session.current === own)
        setAnnounce(
          `Micro actif — ${PROVIDER}. Parlez, puis relisez le texte avant de l’envoyer.`,
        );
    };
    recognition.onresult = (event) => {
      if (!own.open) return;
      let pending = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const words = result?.[0]?.transcript ?? "";
        if (result?.isFinal) handlers.current.append(words);
        else pending += words;
      }
      if (session.current === own) setInterim(pending.trim());
    };
    // An error closes the session at once: some recognizers never send `end` after it.
    recognition.onerror = (event) => {
      if (!own.open) return;
      shut(own, "abort");
      setAnnounce("Dictée arrêtée. Le texte déjà dicté reste dans le message.");
      if (event.error === "aborted") return;
      handlers.current.fail(
        ERRORS[event.error] ??
          "La dictée s’est arrêtée sur une erreur. Le texte déjà dicté reste dans le message.",
      );
    };
    recognition.onend = () => {
      if (!own.open) return;
      shut(own, null);
      setAnnounce("Dictée terminée. Relisez le texte avant de l’envoyer.");
    };
    session.current = own;
    try {
      recognition.start();
    } catch {
      session.current = null;
      detach(own);
      return handlers.current.fail(UNSUPPORTED);
    }
    setListening(true);
    setInterim("");
    setAnnounce("Ouverture du micro…");
  }

  useEffect(() => {
    if (!listening) return;
    const hidden = () => {
      if (document.hidden) stop();
    };
    const blur = () => {
      if (session.current?.started) stop();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("blur", blur);
    };
  }, [listening, stop]);
  useEffect(() => cancel, [cancel]);

  return { listening, interim, announce, start, stop, cancel };
}
