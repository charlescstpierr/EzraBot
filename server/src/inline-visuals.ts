import MarkdownIt from 'markdown-it';

/**
 * Inline visuals: `mermaid` and `visual` fenced blocks in a chat reply. Shared by the server, the browser and the phone,
 * which receives a byte-for-byte copy: no Node import here, only `markdown-it`.
 */
export const INLINE_VISUAL_LIMITS = {
  maxPerMessage: 3,
  maxCharsPerBlock: 8_000,
  maxConcurrentIframes: 3,
  minHeightPx: 80,
  maxHeightPx: 1_200,
  titleMaxChars: 120,
  /** The static copy a drawn visual sends back for the HTML export. */
  svgSnapshotMaxBytes: 200_000,
  pngSnapshotMaxBytes: 500_000,
  /** The frame reports its height, and the page applies it, at most this often. */
  heightThrottleMs: 80,
} as const;

export type InlineVisualKind = 'mermaid' | 'visual';

/** The CSS variables a visual reads, `--ez-<name>`, each naming a token of the application's palette. */
export const VISUAL_THEME_ALIASES = {
  bg: 'background', surface: 'surface', 'surface-hover': 'surface-hover', border: 'border', 'border-strong': 'border-strong',
  ink: 'foreground', 'ink-soft': 'muted-foreground', 'ink-muted': 'subtle-foreground', accent: 'accent', 'accent-surface': 'accent-surface',
  'accent-ink': 'accent-foreground', ok: 'success', warn: 'warning', danger: 'danger', 'code-bg': 'code-bg',
} as const;

/**
 * `index` counts every visual block of the message from 0, rendered or not, so a route names one block stably.
 * `incomplete`: its fence never closed, so its code was cut off and is never run.
 */
export type InlineVisualBlock = {
  index: number;
  kind: InlineVisualKind;
  title: string;
  code: string;
  charCount: number;
  status: 'ready' | 'too_large' | 'limit_reached' | 'incomplete';
};

/** `streaming`: a block of a reply still being written, with no stored message to render it from. `incomplete`: its fence never closed. */
export type InlineVisualSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'visual'; block: InlineVisualBlock }
  | { kind: 'streaming'; visualKind: InlineVisualKind; title: string; incomplete: boolean };

const FALLBACK_TITLES: Record<InlineVisualKind, string> = { mermaid: 'Diagramme', visual: 'Visuel intégré' };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? entity;
    const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** One line of at most `titleMaxChars` code points, without control characters. */
function cleanTitle(text: string): string {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  return Array.from(line).slice(0, INLINE_VISUAL_LIMITS.titleMaxChars).join('').trim();
}

function htmlElementText(code: string, tag: 'title' | 'h1'): string {
  const inner = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'i').exec(code)?.[1];
  return inner === undefined ? '' : cleanTitle(decodeEntities(inner.replace(/<[^>]*>/g, ' ')));
}

/** The kind and title of a fence whose language is `mermaid` or `visual`; null for any other fence. */
export function classifyVisualFence(info: string, code: string): { kind: InlineVisualKind; title: string } | null {
  const trimmed = info.trim();
  const language = trimmed.split(/\s+/, 1)[0]?.toLowerCase();
  if (language !== 'mermaid' && language !== 'visual') return null;
  const named = cleanTitle(trimmed.slice(language.length));
  if (named) return { kind: language, title: named };
  const found = language === 'visual' ? htmlElementText(code, 'title') || htmlElementText(code, 'h1') : '';
  return { kind: language, title: found || FALLBACK_TITLES[language] };
}

let markdown: ReturnType<typeof MarkdownIt> | undefined;

type Line = { start: number; end: number };
/** A top-level fence, located in the source by its lines. `end` excludes the line break after its last line. */
type Fence = { start: number; end: number; info: string; code: string; closed: boolean };

/** Lines as markdown-it counts them: `\r\n`, `\r` and `\n` each end one. */
function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  const breaks = /\r\n?|\n/g;
  let start = 0;
  for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
    lines.push({ start, end: match.index });
    start = match.index + match[0].length;
  }
  lines.push({ start, end: text.length });
  return lines;
}

function topLevelFences(text: string): Fence[] {
  const lines = linesOf(text);
  return (markdown ??= new MarkdownIt({ html: false, linkify: false })).parse(text, {}).flatMap(token => {
    if (token.type !== 'fence' || token.level !== 0 || !token.map) return [];
    const [first, after] = token.map;
    const last = lines[after - 1];
    const opening = lines[first];
    if (!opening || !last) return [];
    const marker = token.markup[0] === '~' ? '~' : '`';
    const closing = new RegExp(`^ {0,3}\\${marker}{${token.markup.length},}[ \\t]*$`);
    const closed = after - 1 > first && closing.test(text.slice(last.start, last.end));
    return [{ start: opening.start, end: last.end, info: token.info, code: token.content, closed }];
  });
}

/**
 * True for every text with a top-level `mermaid` or `visual` fence, and for a few others. A top-level fence opens a
 * line with at most 3 spaces, then 3 or more backticks or tildes; its info string, trimmed, starts with the language,
 * which ends at a space or at the end of the line. markdown-it keeps the info string raw: no escape or entity can
 * spell the language. Indented code, quotes and lists never hold a top-level fence, and this test may still match them.
 */
const MAY_HAVE_VISUAL = /^ {0,3}(?:`{3,}|~{3,})\s*(?:mermaid|visual)(?:$|\s)/im;

/** Splits a reply into Markdown and visual blocks. Text around the blocks is kept verbatim. */
export function parseInlineVisuals(text: string): { segments: InlineVisualSegment[]; blocks: InlineVisualBlock[] } {
  // Most replies hold no visual: they skip the Markdown parse.
  if (!MAY_HAVE_VISUAL.test(text)) return { segments: text ? [{ kind: 'markdown', text }] : [], blocks: [] };
  const segments: InlineVisualSegment[] = [];
  const blocks: InlineVisualBlock[] = [];
  let cursor = 0;
  let ready = 0;
  for (const fence of topLevelFences(text)) {
    const visual = classifyVisualFence(fence.info, fence.code);
    if (!visual) continue;
    const charCount = fence.code.length;
    let status: InlineVisualBlock['status'] = 'ready';
    if (!fence.closed) status = 'incomplete';
    else if (charCount > INLINE_VISUAL_LIMITS.maxCharsPerBlock) status = 'too_large';
    else if (ready >= INLINE_VISUAL_LIMITS.maxPerMessage) status = 'limit_reached';
    else ready += 1;
    const block: InlineVisualBlock = { index: blocks.length, kind: visual.kind, title: visual.title, code: fence.code, charCount, status };
    if (fence.start > cursor) segments.push({ kind: 'markdown', text: text.slice(cursor, fence.start) });
    segments.push({ kind: 'visual', block });
    blocks.push(block);
    cursor = fence.end;
  }
  if (cursor < text.length) segments.push({ kind: 'markdown', text: text.slice(cursor) });
  return { segments, blocks };
}

/**
 * Splits a reply still being written. Every visual block becomes a placeholder, since nothing is stored to render it
 * from yet. A fence not closed yet is still being written, and `incomplete` once the reply is final.
 */
export function parseStreamingInlineVisuals(text: string, final: boolean): InlineVisualSegment[] {
  return parseInlineVisuals(text).segments.map((segment): InlineVisualSegment => segment.kind === 'visual'
    ? { kind: 'streaming', visualKind: segment.block.kind, title: segment.block.title, incomplete: final && segment.block.status === 'incomplete' }
    : segment);
}

function replaceBlocks(text: string, label: (block: InlineVisualBlock) => string): string {
  return parseInlineVisuals(text).segments.map(segment => segment.kind === 'visual' ? label(segment.block) : segment.kind === 'markdown' ? segment.text : '').join('');
}

/** The reply as later turns read it: each visual block is one short line naming it. */
export function condenseInlineVisualsForHistory(text: string): string {
  return replaceBlocks(text, block => `[${block.status === 'incomplete' ? 'Visuel intégré incomplet' : 'Visuel intégré'} : ${block.title}]`);
}

/** The reply as Telegram or Slack receive it: they cannot run a visual. A cut-off one is never promised on the PC. */
export function replaceInlineVisualsForChannel(text: string): string {
  return replaceBlocks(text, block => block.status === 'incomplete'
    ? `[Visuel incomplet : ${block.title}]`
    : `[Visuel : ${block.title} — visible sur l’application ordinateur]`);
}

/** True when a `visual` block names Chart.js, so its frame receives the library. */
export function usesChartJs(code: string): boolean {
  return /\bChart\b/.test(code);
}

/** Where a message came from, as the store recorded it. */
export type VisualProvenance = {
  role: 'user' | 'assistant';
  lane: string | null;
  taskId: string | null;
  toolExecutionId: string | null;
  originKind: string | null;
  channelKind: string | null;
};

export type VisualProvenanceVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'not_assistant' | 'not_chat' | 'receipt' | 'event' | 'external_channel' | 'unknown_origin' };

const RENDERED_ORIGINS: readonly string[] = ['human', 'voice', 'routine', 'checkin'];

/** Only a chat reply to a request of the person, their voice, a routine or a check-in, read on EzraBot itself, renders its visuals. */
export function canRenderInlineVisuals(p: VisualProvenance): VisualProvenanceVerdict {
  if (p.role !== 'assistant') return { allowed: false, reason: 'not_assistant' };
  if (p.lane !== 'chat' || p.taskId !== null) return { allowed: false, reason: 'not_chat' };
  if (p.toolExecutionId !== null) return { allowed: false, reason: 'receipt' };
  if (p.channelKind !== null) return { allowed: false, reason: 'external_channel' };
  if (p.originKind === 'event') return { allowed: false, reason: 'event' };
  if (p.originKind === null || !RENDERED_ORIGINS.includes(p.originKind)) return { allowed: false, reason: 'unknown_origin' };
  return { allowed: true };
}
