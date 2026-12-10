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

/** One spoken text. The page sets the handlers; the port calls them once the speech ends or fails. */
export type Utterance = {
  text: string;
  lang: string;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};
/** The part of speech synthesis that reply playback uses. */
export type SpeechPort = {
  speak(utterance: Utterance): void;
  cancel(): void;
};
declare global {
  interface Window {
    /** Replaces the browser speech synthesis, for tests and for a configured adapter. */
    __minoSpeechSynthesis?: SpeechPort;
  }
}

export const TTS_UNSUPPORTED =
  "La lecture vocale n’est pas disponible dans ce navigateur (par exemple Firefox sans voix installée ou l’application de bureau sous Linux). La réponse reste à lire à l’écran.";
const TTS_EMPTY = "Cette réponse n’a pas de texte à lire à voix haute.";
const TTS_FAILED =
  "La lecture vocale s’est arrêtée sur une erreur du navigateur. La réponse reste à lire à l’écran.";
/** Errors that mean no French voice can speak here, not a passing failure. */
const TTS_MISSING = new Set([
  "synthesis-unavailable",
  "language-unavailable",
  "voice-unavailable",
]);

/** The browser's own synthesis behind the port, or null when this browser has none. */
function speechOf(): SpeechPort | null {
  if (window.__minoSpeechSynthesis) return window.__minoSpeechSynthesis;
  const synth = (window as { speechSynthesis?: SpeechSynthesis })
    .speechSynthesis;
  const Spoken = (
    window as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }
  ).SpeechSynthesisUtterance;
  if (!synth || !Spoken) return null;
  return {
    speak(utterance) {
      const real = new Spoken(utterance.text);
      real.lang = utterance.lang;
      real.onend = () => utterance.onend?.();
      real.onerror = (event) => utterance.onerror?.({ error: event.error });
      synth.speak(real);
    },
    cancel: () => synth.cancel(),
  };
}

/** Text that reads well aloud: no code, no link targets, no Markdown or HTML marks, one pause per line. */
export function stripMarkdownForSpeech(markdown: string): string {
  const text = markdown
    .replace(
      /^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm,
      "\nBloc de code.\n",
    )
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s>)]+>?/g, "lien")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/^ {0,3}([-*_])( *\1){2,} *$/gm, "")
    .replace(/^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/gm, "")
    .replace(/^ {0,3}#{1,6} +/gm, "")
    .replace(/^ {0,3}(> ?)+/gm, "")
    .replace(/^ *[-*+] +(\[[ xX]\] +)?/gm, "")
    .replace(/(\*\*|__)(\S(?:[\s\S]*?\S)?)\1/g, "$2")
    .replace(/\*(\S(?:[^*]*?\S)?)\*/g, "$1")
    .replace(/(^|[^\w])_(\S(?:[^_]*?\S)?)_(?=[^\w]|$)/g, "$1$2")
    .replace(/~~(\S(?:[\s\S]*?\S)?)~~/g, "$1")
    .replace(/\|/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .replace(/ ([,.])/g, "$1")
        .trim(),
    )
    .filter(Boolean)
    .map((line) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`))
    .join(" ");
}

type Playback = {
  id: string;
  port: SpeechPort;
  utterance: Utterance;
  open: boolean;
};

/** A closed playback hears nothing more: a late end or error of a cancelled utterance never touches the next one. */
function silence(own: Playback) {
  own.open = false;
  own.utterance.onend = own.utterance.onerror = null;
}

/**
 * Reads one reply aloud on explicit request. Speaking another reply cancels the first; the same reply again stops it.
 * Playback stops on `stop`, a hidden page and unmount, so leaving a thread or a Bot ends it. Once closed, a playback
 * ignores every late callback.
 */
export function useSpeechPlayback(options: { fail(message: string): void }) {
  const handlers = useRef(options);
  handlers.current = options;
  const playback = useRef<Playback | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");

  /** `cancel` false: the speech has already ended, so only this page lets go of it. */
  const shut = useCallback((own: Playback, cancel: boolean) => {
    silence(own);
    if (playback.current === own) {
      playback.current = null;
      setSpeakingId(null);
    }
    if (!cancel) return;
    try {
      own.port.cancel();
    } catch {
      // The synthesis is already silent or broken: the playback is closed either way.
    }
  }, []);
  const stop = useCallback(() => {
    if (!playback.current) return;
    shut(playback.current, true);
    setAnnounce("Lecture arrêtée.");
  }, [shut]);

  function speak(id: string, text: string) {
    if (playback.current?.id === id) return stop();
    const port = speechOf();
    if (!port) return handlers.current.fail(TTS_UNSUPPORTED);
    const spoken = stripMarkdownForSpeech(text);
    if (!spoken) return handlers.current.fail(TTS_EMPTY);
    if (playback.current) shut(playback.current, true);
    const utterance: Utterance = {
      text: spoken,
      lang: "fr-FR",
      onend: null,
      onerror: null,
    };
    const own: Playback = { id, port, utterance, open: true };
    utterance.onend = () => {
      if (!own.open) return;
      shut(own, false);
      setAnnounce("Lecture terminée.");
    };
    utterance.onerror = (event) => {
      if (!own.open) return;
      shut(own, false);
      if (event.error === "canceled" || event.error === "interrupted")
        return setAnnounce("Lecture arrêtée.");
      setAnnounce("");
      handlers.current.fail(
        TTS_MISSING.has(event.error) ? TTS_UNSUPPORTED : TTS_FAILED,
      );
    };
    // Set before `speak`: a port may end the speech at once, and that end must win.
    playback.current = own;
    setSpeakingId(id);
    setAnnounce("Lecture de la réponse à voix haute…");
    try {
      port.speak(utterance);
    } catch {
      shut(own, false);
      setAnnounce("");
      handlers.current.fail(TTS_UNSUPPORTED);
    }
  }

  useEffect(() => {
    if (!speakingId) return;
    const hidden = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, [speakingId, stop]);
  useEffect(
    () => () => {
      if (playback.current) shut(playback.current, true);
    },
    [shut],
  );

  return { speakingId, announce, speak, stop };
}
