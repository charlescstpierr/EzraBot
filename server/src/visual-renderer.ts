import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INLINE_VISUAL_LIMITS, neutralizeMermaidDirectives, usesChartJs, type InlineVisualBlock } from './inline-visuals.js';

/**
 * The document of one inline visual, served alone in a sandboxed frame. The libraries come from `dist/web/vendor`,
 * inlined, so the frame loads nothing from the network. Its only output is `postMessage` to the page: its height and,
 * once drawn, a static snapshot for the HTML export.
 */
export const VISUAL_THEMES = ['light', 'dark'] as const;
export type VisualTheme = (typeof VISUAL_THEMES)[number];

const VENDOR = { mermaid: 'dist/web/vendor/mermaid.min.js', chart: 'dist/web/vendor/chart.umd.min.js' } as const;
type VendorName = keyof typeof VENDOR;

const vendorCache = new Map<string, string>();

/** A library read once per server root, made safe to sit inside a `<script>` element. */
function vendorScript(root: string, name: VendorName): string {
  const path = join(root, VENDOR[name]);
  const cached = vendorCache.get(path);
  if (cached !== undefined) return cached;
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Bibliothèque des visuels absente : ${VENDOR[name]}. Lancez « npm run build ».`);
  }
  const safe = escapeScript(source);
  vendorCache.set(path, safe);
  return safe;
}

/** Nothing inside can close the `<script>` element that holds it. */
function escapeScript(code: string): string {
  return code.replace(/<\/(script)/gi, '<\\/$1');
}

/** A JavaScript string literal that is also safe inside a `<script>` element. Since ES2019 U+2028 and U+2029 may appear raw. */
function scriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** The tokens of `src/theme/scheme.ts`, under the names visuals use. */
export const VISUAL_THEME_TOKENS: Record<VisualTheme, Record<string, string>> = {
  light: {
    bg: '#ffffff', surface: '#ffffff', 'surface-hover': '#f4f4f5', border: '#e4e4e7', 'border-strong': '#8e8e93',
    ink: '#18181b', 'ink-soft': '#5c5c63', 'ink-muted': '#68686f', accent: '#5e6ad2', 'accent-surface': '#ececee',
    'accent-ink': '#3d46a8', ok: '#2f7a3a', warn: '#b26a1f', danger: '#b3261e', 'code-bg': '#f4f4f5',
  },
  dark: {
    bg: '#0b0b0c', surface: '#141415', 'surface-hover': '#1c1c1e', border: '#2a2a2e', 'border-strong': '#727279',
    ink: '#f4f4f5', 'ink-soft': '#a1a1aa', 'ink-muted': '#93939b', accent: '#8b93f0', 'accent-surface': '#26262a',
    'accent-ink': '#b8bdf8', ok: '#7cc58a', warn: '#e3a45a', danger: '#f28b7d', 'code-bg': '#18181a',
  },
};

function themeStyle(theme: VisualTheme): string {
  const tokens = Object.entries(VISUAL_THEME_TOKENS[theme]).map(([name, value]) => `--ez-${name}:${value}`).join(';');
  return `<style>:root{color-scheme:${theme};${tokens}}`
    + 'html,body{margin:0;background:transparent;color:var(--ez-ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}'
    + 'body{padding:8px;box-sizing:border-box}'
    + 'a[href]{pointer-events:none;cursor:default}'
    + '#root svg{display:block;max-width:100%;height:auto;margin:0 auto}'
    + '.ez-error{margin:0;padding:12px;border:1px solid var(--ez-border);border-radius:8px;background:var(--ez-surface);color:var(--ez-ink-soft)}'
    + '</style>';
}

const { minHeightPx, maxHeightPx } = INLINE_VISUAL_LIMITS;
const SVG_SNAPSHOT_MAX = 200_000;
const PNG_SNAPSHOT_MAX = 500_000;

/**
 * Sends the clamped height when it changes, at most every 80 ms, and keeps links and forms from navigating.
 * `window.__ezSnapshot` posts a static copy of the visual once.
 */
const BRIDGE = `(function(){
var last=0,timer=0,sent=false;
function measure(){var d=document.documentElement,b=document.body;var h=Math.max(d.getBoundingClientRect().height,b?b.scrollHeight:0);return Math.min(${maxHeightPx},Math.max(${minHeightPx},Math.ceil(h)));}
function post(){timer=0;var h=measure();if(h!==last){last=h;window.parent.postMessage({type:'ezrabot:visual-height',height:h},'*');}}
function schedule(){if(!timer)timer=setTimeout(function(){requestAnimationFrame(post);},80);}
window.__ezHeight=schedule;
window.__ezSnapshot=function(format,data){if(sent||typeof data!=='string')return;sent=true;window.parent.postMessage({type:'ezrabot:visual-snapshot',format:format,data:data},'*');};
document.addEventListener('click',function(e){var t=e.target;if(t&&t.closest&&t.closest('a[href]'))e.preventDefault();},true);
document.addEventListener('submit',function(e){e.preventDefault();},true);
if(typeof ResizeObserver==='function'){var o=new ResizeObserver(schedule);o.observe(document.documentElement);if(document.body)o.observe(document.body);}
window.addEventListener('load',schedule);
requestAnimationFrame(schedule);
})();`;

/** Once a lone canvas (Chart.js) has finished its first animation, its pixels become the export's image. */
const CANVAS_SNAPSHOT = `window.addEventListener('load',function(){setTimeout(function(){
var c=document.querySelectorAll('canvas');if(c.length!==1)return;
try{var url=c[0].toDataURL('image/png');if(url.length<=${PNG_SNAPSHOT_MAX})window.__ezSnapshot('png',url);}catch(e){}
},1200);});`;

/** YAML front matter carries a `config:` block that would reconfigure Mermaid. */
const FRONTMATTER = /^\s*---[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/;

/** The diagram without front matter or `%%{…}%%` directives, repeated until neither can reappear. */
export function mermaidDiagramSource(code: string): string {
  let current = code;
  let previous: string;
  do {
    previous = current;
    current = neutralizeMermaidDirectives(current).replace(FRONTMATTER, '');
  } while (current !== previous);
  return current;
}

function mermaidProgram(source: string, theme: VisualTheme): string {
  const config = {
    startOnLoad: false, securityLevel: 'strict', htmlLabels: false, maxTextSize: INLINE_VISUAL_LIMITS.maxCharsPerBlock,
    theme: theme === 'dark' ? 'dark' : 'default', flowchart: { htmlLabels: false },
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'htmlLabels', 'flowchart'],
  };
  return `(async function(){
var root=document.getElementById('root');
try{
mermaid.initialize(${JSON.stringify(config)});
var out=await mermaid.render('ez-diagram',${scriptString(source)});
root.innerHTML=out.svg;
var svg=root.querySelector('svg');var markup=svg?svg.outerHTML:'';
window.__ezHeight();
if(markup&&markup.length<=${SVG_SNAPSHOT_MAX})window.__ezSnapshot('svg',markup);
}catch(e){
var junk=document.querySelectorAll('#dez-diagram,#ez-diagram,#iez-diagram');for(var i=0;i<junk.length;i++)junk[i].remove();
root.textContent='';var p=document.createElement('p');p.className='ez-error';p.textContent='Impossible d\\u2019afficher ce diagramme.';root.appendChild(p);
window.__ezHeight();
}
})();`;
}

function script(code: string): string {
  return `<script>${escapeScript(code)}</script>`;
}

function mermaidDocument(block: InlineVisualBlock, theme: VisualTheme, root: string): string {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8">${themeStyle(theme)}</head><body><div id="root"></div>`
    + script(BRIDGE) + `<script>${vendorScript(root, 'mermaid')}</script>` + script(mermaidProgram(mermaidDiagramSource(block.code), theme))
    + '</body></html>';
}

/** The person's markup stays as written: a fragment is wrapped, a document receives the theme in its `<head>`. */
function htmlVisualDocument(block: InlineVisualBlock, theme: VisualTheme, root: string): string {
  const chart = usesChartJs(block.code);
  const head = `<meta charset="utf-8">${themeStyle(theme)}${chart ? `<script>${vendorScript(root, 'chart')}</script>` : ''}`;
  const tail = script(BRIDGE) + (chart ? script(CANVAS_SNAPSHOT) : '');
  const code = block.code;
  if (!/<html[\s>]|<head[\s>]|<body[\s>]/i.test(code)) {
    return `<!doctype html><html lang="fr"><head>${head}</head><body>${code}${tail}</body></html>`;
  }
  let page = /^\s*<!doctype/i.test(code) ? code : `<!doctype html>${code}`;
  const headTag = /<head(?:\s[^>]*)?>/i.exec(page);
  const htmlTag = /<html(?:\s[^>]*)?>/i.exec(page);
  if (headTag) page = insertAt(page, headTag.index + headTag[0].length, head);
  else if (htmlTag) page = insertAt(page, htmlTag.index + htmlTag[0].length, `<head>${head}</head>`);
  else page = insertAt(page, /^\s*<!doctype[^>]*>/i.exec(page)?.[0].length ?? 0, `<head>${head}</head>`);
  const lower = page.toLowerCase();
  const bodyEnd = lower.lastIndexOf('</body');
  const htmlEnd = lower.lastIndexOf('</html');
  return insertAt(page, bodyEnd >= 0 ? bodyEnd : htmlEnd >= 0 ? htmlEnd : page.length, tail);
}

function insertAt(text: string, index: number, insert: string): string {
  return text.slice(0, index) + insert + text.slice(index);
}

/** The whole document of a ready block. `root` is the server directory that holds `dist/web/vendor`. */
export function renderInlineVisualHtml(input: { block: InlineVisualBlock; theme: VisualTheme; root: string }): string {
  const { block, theme, root } = input;
  if (block.status !== 'ready') throw new Error('Seul un visuel prêt peut être rendu.');
  return block.kind === 'mermaid' ? mermaidDocument(block, theme, root) : htmlVisualDocument(block, theme, root);
}
