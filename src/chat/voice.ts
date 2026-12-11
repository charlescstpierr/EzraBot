import MarkdownIt, { type Token } from "markdown-it";
import { useCallback, useEffect, useRef, useState } from "react";
import { parseInlineVisuals } from "../../server/src/inline-visuals";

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

export type Utterance = {
  text: string;
  lang: string;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};
export type SpeechPort = {
  speak(utterance: Utterance): void;
  cancel(): void;
  getVoices?: () => readonly unknown[];
};
declare global {
  interface Window {
    __minoSpeechSynthesis?: SpeechPort;
  }
}

export const TTS_UNSUPPORTED =
  "La lecture vocale n’est pas disponible dans ce navigateur. La réponse reste à lire à l’écran.";
export const TTS_NO_VOICE =
  "La lecture vocale n’est pas disponible : aucune voix n’est installée dans ce navigateur ou dans l’application de bureau. La réponse reste à lire à l’écran.";
export const TTS_NO_FRENCH_VOICE =
  "Aucune voix française n’est installée dans ce navigateur. La réponse reste à lire à l’écran.";
const TTS_EMPTY = "Cette réponse n’a pas de texte à lire à voix haute.";
const TTS_FAILED =
  "La lecture vocale s’est arrêtée sur une erreur du navigateur. La réponse reste à lire à l’écran.";
const NO_VOICE_ERRORS = new Set([
  "synthesis-unavailable",
  "voice-unavailable",
]);

function speechOf(): SpeechPort | null {
  let synth: SpeechSynthesis | undefined;
  let Spoken: typeof SpeechSynthesisUtterance | undefined;
  try {
    if (window.__minoSpeechSynthesis) return window.__minoSpeechSynthesis;
    const speaking = window as {
      speechSynthesis?: SpeechSynthesis;
      SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
    };
    synth = speaking.speechSynthesis;
    Spoken = speaking.SpeechSynthesisUtterance;
  } catch {
    return null;
  }
  if (!synth || !Spoken) return null;
  const browser = synth;
  const Real = Spoken;
  return {
    speak(utterance) {
      const real = new Real(utterance.text);
      real.lang = utterance.lang;
      real.onend = () => utterance.onend?.();
      real.onerror = (event) => utterance.onerror?.({ error: event.error });
      browser.speak(real);
    },
    cancel: () => browser.cancel(),
    getVoices: () => browser.getVoices(),
  };
}

function hasNoVoice(port: SpeechPort, error: string): boolean {
  if (NO_VOICE_ERRORS.has(error)) return true;
  if (error !== "synthesis-failed") return false;
  try {
    return port.getVoices?.().length === 0;
  } catch {
    return false;
  }
}

const markdown = new MarkdownIt({ html: true }).disable("html_block");
const URL_PATTERN = /https?:\/\/[^\s<>]+/g;

function spokenInline(children: readonly Token[]): string {
  let text = "";
  for (const child of children) {
    if (child.type === "text" || child.type === "code_inline")
      text += child.content.replace(URL_PATTERN, "lien");
    else if (child.type === "image")
      text += spokenInline(child.children ?? []);
    else if (child.type === "softbreak" || child.type === "hardbreak")
      text += "\n";
  }
  return text;
}

/** A `mermaid` or `visual` block is read as its title, never as its source. A cut-off one is named incomplete. */
export function stripMarkdownForSpeech(source: string): string {
  const spoken = parseInlineVisuals(source)
    .segments.map((segment) =>
      segment.kind === "visual"
        ? `\n\n${segment.block.status === "incomplete" ? "Visuel incomplet" : "Visuel"} : ${segment.block.title}\n\n`
        : segment.kind === "markdown"
          ? segment.text
          : "",
    )
    .join("");
  let text = "";
  for (const token of markdown.parse(spoken, {})) {
    if (token.type === "fence" || token.type === "code_block")
      text += "\nBloc de code.\n";
    else if (token.type === "inline")
      text += `${spokenInline(token.children ?? [])} `;
    else if (
      token.type === "paragraph_close" ||
      token.type === "heading_close" ||
      token.type === "tr_close"
    )
      text += "\n";
  }
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .replace(/ ([,.])/g, "$1")
        .trim()
        .replace(/^\[[ xX]\] /, ""),
    )
    .filter(Boolean)
    .map((line) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`))
    .join(" ");
}

type Playback = { id: string; port: SpeechPort };

export function useSpeechPlayback(options: {
  blocked: boolean;
  fail(message: string): void;
}) {
  const handlers = useRef(options);
  handlers.current = options;
  const playback = useRef<Playback | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");

  const release = useCallback((own: Playback) => {
    if (playback.current !== own) return;
    playback.current = null;
    setSpeakingId(null);
  }, []);
  const cancelPlayback = useCallback(
    (own: Playback) => {
      release(own);
      try {
        own.port.cancel();
      } catch {}
    },
    [release],
  );
  const stop = useCallback(() => {
    if (!playback.current) return;
    cancelPlayback(playback.current);
    setAnnounce("Lecture arrêtée.");
  }, [cancelPlayback]);

  function speak(id: string, text: string) {
    if (playback.current?.id === id) return stop();
    if (handlers.current.blocked) return;
    const port = speechOf();
    if (!port) return handlers.current.fail(TTS_UNSUPPORTED);
    const spoken = stripMarkdownForSpeech(text);
    if (!spoken) return handlers.current.fail(TTS_EMPTY);
    if (playback.current) cancelPlayback(playback.current);
    const own: Playback = { id, port };
    const utterance: Utterance = {
      text: spoken,
      lang: "fr-FR",
      onend: () => {
        if (playback.current !== own) return;
        release(own);
        setAnnounce("Lecture terminée.");
      },
      onerror: (event) => {
        if (playback.current !== own) return;
        release(own);
        if (event.error === "canceled" || event.error === "interrupted")
          return setAnnounce("Lecture arrêtée.");
        setAnnounce("");
        handlers.current.fail(
          event.error === "language-unavailable"
            ? TTS_NO_FRENCH_VOICE
            : hasNoVoice(port, event.error)
              ? TTS_NO_VOICE
              : TTS_FAILED,
        );
      },
    };
    playback.current = own;
    setSpeakingId(id);
    setAnnounce("Lecture de la réponse à voix haute…");
    try {
      port.speak(utterance);
    } catch {
      release(own);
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
      if (playback.current) cancelPlayback(playback.current);
    },
    [cancelPlayback],
  );

  return { speakingId, announce, speak, stop };
}
