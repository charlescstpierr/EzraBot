import {
  VISUAL_THEME_ALIASES,
  type InlineVisualKind,
} from "../../server/src/inline-visuals";
import {
  VISUAL_ICON_SPRITE,
  VISUAL_KIT_STYLE,
} from "../../server/src/visual-kit";
import { THEME_PALETTES, type ThemeMode } from "../theme/scheme";

/** The file runs no script and loads nothing: only its own styles and `data:` images and fonts. */
export const STATIC_EXPORT_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none';";

const HTML_TAGS = new Set(
  "div span p h1 h2 h3 h4 h5 h6 section article header footer main nav aside ul ol li dl dt dd table thead tbody tfoot tr th td caption colgroup col figure figcaption blockquote pre code strong b em i u s small sub sup mark br hr img details summary label output progress meter time abbr style".split(
    " ",
  ),
);
const SVG_TAGS = new Set(
  "svg g path rect circle ellipse line polyline polygon text tspan defs lineargradient radialgradient stop marker clippath mask pattern symbol use title desc image style".split(
    " ",
  ),
);
const VOID_TAGS = new Set(
  "area base br col embed hr img input keygen link meta param source track wbr".split(
    " ",
  ),
);
/** Their content is text up to their end tag, in the HTML parser. Only `style` keeps it. */
const RAW_TEXT_TAGS = new Set(
  "script style textarea title xmp iframe noembed noframes noscript".split(" "),
);
/** Removed with all they hold. Any other unknown element is unwrapped: its tags go, its allowed children stay. */
const DROPPED_TAGS = new Set(
  "script iframe object embed foreignobject template noscript noembed noframes textarea xmp select math animate animatemotion animatetransform animatecolor set handler video audio canvas".split(
    " ",
  ),
);
const ATTRIBUTES = new Set(
  "class id style role title alt width height colspan rowspan scope headers span open value min max low high optimum datetime lang dir start reversed viewbox xmlns xmlns:xlink fill fill-rule fill-opacity stroke stroke-width stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity opacity clip-rule d x y x1 y1 x2 y2 cx cy r rx ry fx fy points transform text-anchor dominant-baseline alignment-baseline font-size font-weight font-family font-style letter-spacing text-decoration dx dy offset stop-color stop-opacity marker-end marker-start marker-mid markerwidth markerheight markerunits refx refy orient clip-path mask preserveaspectratio gradientunits gradienttransform spreadmethod patternunits patterntransform patterncontentunits clippathunits maskunits maskcontentunits textlength lengthadjust vector-effect visibility display paint-order src href xlink:href".split(
    " ",
  ),
);
const RASTER_DATA_URL =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const FRAGMENT = /^#[A-Za-z0-9_-]+$/;
const URL_FUNCTION = /url\s*\(/i;
const LOCAL_URL_FUNCTION = /^url\(\s*(['"]?)#[A-Za-z0-9_-]+\1\s*\)$/i;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  colon: ":",
  lpar: "(",
  rpar: ")",
  sol: "/",
  num: "#",
  tab: "\t",
  newline: "\n",
};

/** Character references as the browser would read them in an attribute, so a check sees the value it will use. */
function decodeAttribute(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi,
    (entity, name: string) => {
      if (name[0] !== "#") return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );
}

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Keeps well-formed character references, which the browser reads as text, and escapes every other `&`, `<` and `>`. */
const escapeText = (text: string) =>
  text
    .replace(/&(?!(?:#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);)/gi, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/**
 * CSS that loads and runs nothing: no comment, escape or `<` to hide a keyword or close the style element, no
 * `@import`, `expression(`, script URL, `behavior` or `-moz-binding`, and no URL other than a `data:image/` or a `#` fragment.
 */
export function sanitizeCss(css: string): string {
  const kept: string[] = [];
  const cleaned = css
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, "")
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "")
    .replace(/[\\<]/g, "")
    .replace(/@import[^;]*;?/gi, "")
    .replace(/expression\s*\(/gi, "invalid(")
    .replace(/(?:java|vb)script\s*:/gi, "invalid:")
    .replace(/behavior\s*:/gi, "invalid:")
    .replace(/-moz-binding/gi, "invalid")
    .replace(
      /url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi,
      (match, _quote: string, target: string) => {
        if (!/^(?:data:image\/|#)/i.test(target.trim())) return "none";
        kept.push(match);
        return `\u0001${kept.length - 1}\u0001`;
      },
    )
    .replace(/\b(?:url|src|image-set|-webkit-image-set)\s*\(/gi, "invalid(");
  return cleaned.replace(/\u0001(\d+)\u0001/g, (_, i: string) => kept[+i]!);
}

function cleanAttribute(tag: string, name: string, raw: string): string | null {
  if (
    name.startsWith("on") ||
    !(ATTRIBUTES.has(name) || name.startsWith("aria-"))
  )
    return null;
  const value = decodeAttribute(raw);
  if (name === "src")
    return tag === "img" && RASTER_DATA_URL.test(value) ? value : null;
  if (name === "href" || name === "xlink:href") {
    if (tag === "use") return FRAGMENT.test(value) ? value : null;
    return tag === "image" && RASTER_DATA_URL.test(value) ? value : null;
  }
  if (name === "style") return sanitizeCss(value).trim() || null;
  if (/(?:java|vb)script\s*:/i.test(value.replace(/\s+/g, ""))) return null;
  if (URL_FUNCTION.test(value))
    return LOCAL_URL_FUNCTION.test(value.trim()) ? value : null;
  return value;
}

const ATTRIBUTE_NAME = /[^\s/>][^\s/>=]*/y;
const UNQUOTED_VALUE = /[^\s>]*/y;
const END_TAG = /<\/([A-Za-z][^\s/>]*)[^>]*>?/y;
const START_TAG = /<([A-Za-z][^\s/>]*)/y;

/** The text a sticky pattern matches at `at`, its first group when it has one. */
function match(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  const found = pattern.exec(text);
  return found ? (found[1] ?? found[0]) : undefined;
}

type Open = { tag: string; svg: boolean; hidden: boolean; emitted: boolean };
type Attribute = { name: string; value: string };

/** The attributes of a start tag from `from` (just after its name), and where the tag ends. */
function readAttributes(
  html: string,
  from: number,
): { attributes: Attribute[]; selfClosing: boolean; end: number } {
  const attributes: Attribute[] = [];
  let i = from;
  let selfClosing = false;
  while (i < html.length) {
    const char = html[i]!;
    if (char === ">") return { attributes, selfClosing, end: i + 1 };
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === "/") {
      selfClosing = html[i + 1] === ">";
      i += 1;
      continue;
    }
    selfClosing = false;
    const name = match(ATTRIBUTE_NAME, html, i)!.toLowerCase();
    i += name.length;
    while (/\s/.test(html[i] ?? "")) i += 1;
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (/\s/.test(html[i] ?? "")) i += 1;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        const stop = close === -1 ? html.length : close;
        value = html.slice(i + 1, stop);
        i = stop + 1;
      } else {
        value = match(UNQUOTED_VALUE, html, i)!;
        i += value.length;
      }
    }
    if (!attributes.some((a) => a.name === name))
      attributes.push({ name, value });
  }
  return { attributes, selfClosing, end: html.length };
}

/**
 * Static HTML and SVG from untrusted markup, by allowlist. The output is rebuilt from scratch: only listed elements and
 * attributes, every attribute double-quoted and escaped, every text escaped, `<style>` content through `sanitizeCss`.
 * Pure string code, so Node tests and the browser run the same filter.
 */
export function sanitizeStaticVisualMarkup(html: string): string {
  const out: string[] = [];
  const stack: Open[] = [];
  const top = () => stack[stack.length - 1];
  const inSvg = () => top()?.svg ?? false;
  const hidden = () => top()?.hidden ?? false;
  let i = 0;

  const closeTo = (index: number) => {
    while (stack.length > index) {
      const open = stack.pop()!;
      if (open.emitted) out.push(`</${open.tag}>`);
    }
  };

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (!hidden()) out.push(escapeText(html.slice(i)));
      break;
    }
    if (lt > i && !hidden()) out.push(escapeText(html.slice(i, lt)));
    i = lt;
    const rest = html.slice(i, i + 4);
    if (rest.startsWith("<!--")) {
      const close = html.indexOf("-->", i + 4);
      i = close === -1 ? html.length : close + 3;
      continue;
    }
    if (rest[1] === "!" || rest[1] === "?") {
      const close = html.indexOf(">", i);
      i = close === -1 ? html.length : close + 1;
      continue;
    }
    END_TAG.lastIndex = i;
    const endTag = END_TAG.exec(html);
    if (endTag) {
      i = END_TAG.lastIndex;
      const tag = endTag[1]!.toLowerCase();
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]!.tag === tag) {
          closeTo(s);
          break;
        }
      }
      continue;
    }
    const name = match(START_TAG, html, i);
    if (!name) {
      if (!hidden()) out.push("&lt;");
      i += 1;
      continue;
    }
    const tag = name.toLowerCase();
    const { attributes, selfClosing, end } = readAttributes(
      html,
      i + 1 + name.length,
    );
    i = end;
    const svg = inSvg() || tag === "svg";
    const allowed = svg ? SVG_TAGS.has(tag) : HTML_TAGS.has(tag);
    const dropped =
      DROPPED_TAGS.has(tag) || (tag === "title" && !inSvg()) || hidden();

    if (tag === "plaintext") break;
    if (RAW_TEXT_TAGS.has(tag) && !(svg && tag === "title")) {
      const close = new RegExp(`</${tag}(?=[\\s/>])[^>]*>?`, "gi");
      close.lastIndex = i;
      const found = close.exec(html);
      const text = html.slice(i, found ? found.index : html.length);
      i = found ? close.lastIndex : html.length;
      if (tag === "style" && !dropped) {
        const css = sanitizeCss(text);
        out.push(`<style>${svg ? escapeText(css) : css}</style>`);
      }
      continue;
    }
    if (VOID_TAGS.has(tag)) {
      if (allowed && !dropped)
        out.push(`<${tag}${serialize(tag, attributes)}>`);
      continue;
    }
    const emit = allowed && !dropped;
    if (emit)
      out.push(
        `<${tag}${serialize(tag, attributes)}${svg && selfClosing ? " /" : ""}>`,
      );
    if (svg && selfClosing) continue;
    stack.push({ tag, svg, hidden: dropped, emitted: emit });
  }
  closeTo(0);
  return out.join("");
}

function serialize(tag: string, attributes: Attribute[]): string {
  let text = "";
  for (const { name, value } of attributes) {
    const clean = cleanAttribute(tag, name, value);
    if (clean !== null) text += ` ${name}="${escapeHtml(clean)}"`;
  }
  return text;
}

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

export type VisualSnapshot = { format: "svg" | "png"; data: string };

/**
 * A standalone page that shows the visual without running anything: the rendered snapshot when there is one, else the
 * filtered source. It carries the palette, the `--ez-*` names and the kit the live frame gives a visual, so both look
 * the same; the filtered source also gets the icons its `<use href="#i-…">` draw.
 */
export function buildStaticVisualExportHtml(input: {
  kind: InlineVisualKind;
  title: string;
  code: string;
  theme: ThemeMode;
  snapshot?: VisualSnapshot | null;
}): string {
  const title = escapeHtml(input.title);
  const palette = THEME_PALETTES[input.theme];
  const tokens = [
    ...Object.entries(palette),
    ...Object.entries(VISUAL_THEME_ALIASES).map(
      ([alias, token]) => [alias, palette[token]] as const,
    ),
  ]
    .map(([name, value]) => `--ez-${name}:${value};`)
    .join("");
  const { snapshot } = input;
  const body =
    snapshot?.format === "svg"
      ? sanitizeStaticVisualMarkup(snapshot.data)
      : snapshot?.format === "png" && PNG_DATA_URL.test(snapshot.data)
        ? `<figure><img src="${snapshot.data}" alt="${title}"></figure>`
        : input.kind === "visual"
          ? `${sanitizeStaticVisualMarkup(input.code)}\n${VISUAL_ICON_SPRITE}`
          : `<pre><code>${escapeHtml(input.code)}</code></pre>`;
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${STATIC_EXPORT_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>:root{color-scheme:${input.theme};${tokens}}body{margin:0;padding:24px;background:var(--ez-background);color:var(--ez-foreground);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}:where(figure){margin:0}:where(img,svg){max-width:100%;height:auto}:where(pre){overflow:auto;padding:16px;border-radius:8px;background:var(--ez-code-bg)}:where(table){border-collapse:collapse}:where(th,td){padding:6px 10px;border:1px solid var(--ez-border)}</style>
${VISUAL_KIT_STYLE}
</head>
<body>
${body}
</body>
</html>
`;
}

/** `visuel-<titre>-<n>.html`, `n` counting from 1 for the block `index` 0. */
export function visualExportFilename(title: string, index: number): string {
  const slug = title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `visuel-${slug ? `${slug}-` : ""}${index + 1}.html`;
}
