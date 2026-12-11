import { useEffect, useRef, useState } from "react";

export type MascotLive = "thinking" | "writing";

const SHEET_URL = "/assets/symbols.svg";

/** True once the profile symbols live in this page, so `<use>` resolves without a request. */
let spriteInPage = false;
let sheet: Promise<Document> | undefined;
function symbolSheet(): Promise<Document> {
  sheet ??= fetch(SHEET_URL)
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
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener?.(onChange);
    }
  }, []);
  const host = useRef<HTMLSpanElement>(null);
  const [inPage, setInPage] = useState(spriteInPage);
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
      () => {},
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
  useEffect(() => {
    const node = host.current;
    if (!moving || !node) return;
    let visible = true;
    const update = () => setPaused(!visible || document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      update();
    });
    observer.observe(node);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [moving]);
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
        <svg viewBox="0 0 100 90" style={style}>
          <use href={`${inPage ? "" : SHEET_URL}#profile-${shape}`} />
        </svg>
      )}
    </span>
  );
}
