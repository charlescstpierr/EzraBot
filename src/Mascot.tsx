import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { takeBootRead } from "./boot-reads";

export type MascotLive = "thinking" | "writing";

const SHEET_URL = "/assets/symbols.svg";

/** True once the profile symbols live in this page, so `<use>` resolves without a request. */
let spriteInPage = false;
let sheet: Promise<Document> | undefined;
function symbolSheet(): Promise<Document> {
  // The page head may have begun this read before the app loaded. A failed early read is made again here.
  sheet ??= (takeBootRead("symbols") ?? Promise.resolve(null))
    .then((read) => read ?? fetch(SHEET_URL))
    .then((r) => {
      if (!r.ok) throw new Error(`symbols.svg: ${r.status}`);
      return r.text();
    })
    .then((raw) => {
      const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
      putSpriteInPage(doc);
      return doc;
    })
    .catch((error: unknown) => {
      sheet = undefined;
      throw error;
    });
  return sheet;
}

/** Copies the profile symbols into one hidden `<svg>` of the page. The other symbols stay out: their ids could clash with the page. */
function putSpriteInPage(doc: Document) {
  if (spriteInPage) return;
  const symbols = doc.querySelectorAll('symbol[id^="profile-"]');
  if (!symbols.length) throw new Error("symbols.svg: aucun profil");
  const sprite = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  sprite.setAttribute("aria-hidden", "true");
  sprite.setAttribute(
    "style",
    "position:absolute;width:0;height:0;overflow:hidden",
  );
  for (const symbol of symbols)
    sprite.appendChild(document.importNode(symbol, true));
  document.body.appendChild(sprite);
  spriteInPage = true;
}

function faceMarkup(doc: Document, shape: string): string | null {
  const symbol = doc.getElementById(`profile-${shape}`);
  if (!symbol) return null;
  const face = symbol.cloneNode(true) as Element;
  face.lastElementChild?.setAttribute("class", "mascot-eyes");
  return face.innerHTML;
}

/** One query for the whole page. Only a mascot that can move subscribes to it. */
let motionQuery: MediaQueryList | null | undefined;
function reducedMotionQuery(): MediaQueryList | null {
  motionQuery ??=
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  return motionQuery;
}
function subscribeReducedMotion(onChange: () => void) {
  const query = reducedMotionQuery();
  if (!query) return () => {};
  if (typeof query.addEventListener === "function") {
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }
  query.addListener?.(onChange);
  return () => query.removeListener?.(onChange);
}
const reducedMotionNow = () => reducedMotionQuery()?.matches ?? false;
const noSubscription = () => () => {};
const notReduced = () => false;
/** A still mascot reads no media query and keeps no listener. */
function useReducedMotion(canMove: boolean): boolean {
  return useSyncExternalStore(
    canMove ? subscribeReducedMotion : noSubscription,
    canMove ? reducedMotionNow : notReduced,
    notReduced,
  );
}

export function Mascot({
  shape = "sprout",
  color = "#8de343",
  size = 40,
  animated = false,
  live,
}: {
  shape?: string;
  color?: string;
  size?: number;
  animated?: boolean;
  live?: MascotLive;
}) {
  const reduced = useReducedMotion(animated || Boolean(live));
  const host = useRef<HTMLSpanElement>(null);
  const [inPage, setInPage] = useState(spriteInPage);
  /** The sheet could not come into the page: each `<use>` then asks the browser for the file itself. */
  const [sheetFailed, setSheetFailed] = useState(false);
  const state = reduced ? "static" : (live ?? (animated ? "idle" : "static"));
  const moving = state !== "static";
  const eyes = state === "thinking" || state === "writing";
  const [face, setFace] = useState<{ shape: string; markup: string | null }>();
  const [paused, setPaused] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );
  useEffect(() => {
    if (inPage) return;
    let current = true;
    symbolSheet().then(
      () => current && setInPage(true),
      () => current && setSheetFailed(true),
    );
    return () => {
      current = false;
    };
  }, [inPage]);
  useEffect(() => {
    if (!eyes) return;
    let current = true;
    symbolSheet()
      .then(
        (doc) => faceMarkup(doc, shape),
        () => null,
      )
      .then((markup) => current && setFace({ shape, markup }));
    return () => {
      current = false;
    };
  }, [shape, eyes]);
  const idle = state === "idle";
  useEffect(() => {
    const node = host.current;
    if (!moving || !node) return;
    let visible = true;
    // Only a window that loses focus after mount pauses the idle mascot: a page opened in the background still moves.
    let blurred = false;
    const update = () => setPaused(!visible || document.hidden || blurred);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      update();
    });
    const blur = () => {
      blurred = true;
      update();
    };
    const focus = () => {
      blurred = false;
      update();
    };
    observer.observe(node);
    document.addEventListener("visibilitychange", update);
    // A reply being written keeps its live mascot moving; only the decorative idle one rests.
    if (idle) {
      window.addEventListener("blur", blur);
      window.addEventListener("focus", focus);
    }
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
    };
  }, [moving, idle]);
  const style = { "--bot-color": color } as React.CSSProperties;
  return (
    <span
      ref={host}
      className="mascot"
      style={{ width: size, height: size * 0.9 }}
      aria-hidden="true"
      data-mascot-state={state}
      data-paused={moving && paused ? "" : undefined}
    >
      {eyes && face?.shape === shape && face.markup ? (
        <svg
          viewBox="0 0 100 90"
          style={style}
          dangerouslySetInnerHTML={{ __html: face.markup }}
        />
      ) : (
        // Until the sheet is in the page, the face stays empty: a `<use>` of the file would read it once more.
        <svg viewBox="0 0 100 90" style={style}>
          {(inPage || sheetFailed) && (
            <use href={`${inPage ? "" : SHEET_URL}#profile-${shape}`} />
          )}
        </svg>
      )}
    </span>
  );
}
