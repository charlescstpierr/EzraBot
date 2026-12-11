import { memo } from "react";
import { renderMarkdownHtml } from "../server/web/markdown";

const CACHE_ENTRIES = 500;
const CACHE_CHARS = 2_000_000;
/** Rendered HTML by source text, least recently used first. A thread shown again is not parsed again. */
const rendered = new Map<string, string>();
let cachedChars = 0;
function html(text: string): string {
  const hit = rendered.get(text);
  if (hit !== undefined) {
    rendered.delete(text);
    rendered.set(text, hit);
    return hit;
  }
  const out = renderMarkdownHtml(text);
  rendered.set(text, out);
  cachedChars += text.length + out.length;
  for (const [oldest, value] of rendered) {
    if (rendered.size <= CACHE_ENTRIES && cachedChars <= CACHE_CHARS) break;
    rendered.delete(oldest);
    cachedChars -= oldest.length + value.length;
  }
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div
      className="markdown"
      onClick={(event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const button = target.closest<HTMLButtonElement>("button.code-copy");
        const code = button?.parentElement?.querySelector("pre code");
        if (!button || !code) return;
        if (!navigator.clipboard) {
          button.textContent = "Copie impossible";
          return;
        }
        void navigator.clipboard.writeText(code.textContent ?? "").then(
          () => {
            button.textContent = "Copié";
          },
          () => {
            button.textContent = "Copie impossible";
          },
        );
      }}
      dangerouslySetInnerHTML={{ __html: html(text) }}
    />
  );
});
