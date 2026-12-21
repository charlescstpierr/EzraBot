import type { VISUAL_THEME_ALIASES } from './inline-visuals.js';

/**
 * The offline kit every `visual` block receives: layout classes, styled native controls, an icon sprite and the theme
 * of Chart.js and Mermaid. Shared by the live frame and the static HTML export, so no Node import here.
 */
export const VISUAL_KIT_VERSION = 1;

export const VISUAL_THEMES = ['light', 'dark'] as const;
export type VisualTheme = (typeof VISUAL_THEMES)[number];
export type VisualThemeTokens = Record<keyof typeof VISUAL_THEME_ALIASES, string>;

export const VISUAL_FONT_FAMILY = 'system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif';

/**
 * All kit defaults sit inside `:where()`, giving zero specificity so any class of the visual's own CSS wins. Heading
 * and paragraph resets stay scoped inside kit containers so plain HTML visuals keep browser defaults. Words wrap whole:
 * a word breaks only when it alone is wider than its box, never `anywhere` or `break-all`.
 */
export const VISUAL_KIT_CSS = [
  ':where(*,*::before,*::after){box-sizing:border-box}',
  ':where(body){overflow-wrap:break-word;word-break:normal;hyphens:auto;-webkit-hyphens:auto}',
  ':where(img,canvas,video){max-width:100%}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-callout,.ez-control,.ez-stat) :where(h1,h2,h3,h4,p){margin:0}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-callout,.ez-control,.ez-stat) :where(h1,h2,h3,h4){line-height:1.3;font-weight:600;text-wrap:balance;color:var(--ez-ink)}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-callout,.ez-control,.ez-stat) :where(h1){font-size:1.35em}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-callout,.ez-control,.ez-stat) :where(h2){font-size:1.18em}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-callout,.ez-control,.ez-stat) :where(h3,h4){font-size:1.05em}',
  ':where(.ez-title){display:flex;align-items:center;gap:.5rem;margin:0;font-size:1.02em;line-height:1.3;font-weight:650;letter-spacing:-.01em;text-wrap:balance;color:var(--ez-ink)}',
  ':where(.ez-muted){color:var(--ez-ink-soft);font-size:.92em}',
  ':where(.ez-tone-blue){--ez-tone:light-dark(#2563eb,#60a5fa)}',
  ':where(.ez-tone-green){--ez-tone:light-dark(#0f7f74,#4fc7b7)}',
  ':where(.ez-tone-amber){--ez-tone:light-dark(#b8561b,#f0a35e)}',
  ':where(.ez-tone-purple){--ez-tone:light-dark(#7c3aed,#a78bfa)}',
  ':where(.ez-icon-box){display:inline-flex;align-items:center;justify-content:center;width:1.85em;height:1.85em;border-radius:8px;background:color-mix(in srgb,var(--ez-tone,var(--ez-accent)) 14%,var(--ez-surface));border:1px solid color-mix(in srgb,var(--ez-tone,var(--ez-accent)) 28%,transparent);color:var(--ez-tone,var(--ez-accent));flex:none}',
  ':where(.ez-stack,.ez-layer,.ez-card,.ez-stat,.ez-control){display:flex;flex-direction:column;gap:.5rem;min-width:0}',
  ':where(.ez-stack){gap:.625rem;padding:.25rem}',
  ':where(.ez-row){display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;min-width:0}',
  ':where(.ez-grid){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr));gap:.625rem;min-width:0}',
  ':where(.ez-stack>*,.ez-row>*,.ez-grid>*,.ez-layer>*,.ez-card>*){min-width:0}',
  ':where(.ez-layer){padding:.875rem 1rem;border:1px solid var(--ez-border);border-radius:14px;gap:.625rem;background:color-mix(in srgb,var(--ez-surface-hover) 55%,var(--ez-surface));box-shadow:0 1px 2px light-dark(rgba(0,0,0,.04),rgba(0,0,0,.22))}',
  ':where(.ez-card){gap:.3rem;padding:.75rem .875rem;border:1px solid var(--ez-border);border-radius:10px;background:var(--ez-surface);box-shadow:0 1px 2px light-dark(rgba(0,0,0,.03),rgba(0,0,0,.18))}',
  ':where(.ez-layer--accent,.ez-card--accent){border-color:color-mix(in srgb,var(--ez-accent) 42%,var(--ez-border));background:color-mix(in srgb,var(--ez-accent) 10%,var(--ez-surface))}',
  ':where(.ez-layer.ez-tone-blue,.ez-layer.ez-tone-green,.ez-layer.ez-tone-amber,.ez-layer.ez-tone-purple,.ez-card.ez-tone-blue,.ez-card.ez-tone-green,.ez-card.ez-tone-amber,.ez-card.ez-tone-purple){border-color:color-mix(in srgb,var(--ez-tone) 34%,var(--ez-border));background:color-mix(in srgb,var(--ez-tone) 9%,var(--ez-surface))}',
  ':where(.ez-scene){position:relative;overflow:hidden}',
  ':where(.ez-node){display:inline-flex;align-items:center;gap:.375rem;max-width:100%;padding:.35rem .7rem;border:1px solid var(--ez-border-strong);border-radius:999px;background:var(--ez-surface);font-size:.875em}',
  ':where(.ez-arrow){display:flex;align-items:center;justify-content:center;gap:.375rem;min-height:1.6rem;color:var(--ez-ink-soft);font-size:.8125em;line-height:1.3;text-align:center}',
  ':where(.ez-arrow)::before{content:"\\2193";font-size:1.125em;line-height:1;color:var(--ez-ink-soft)}',
  ':where(.ez-arrow--up)::before{content:"\\2191"}:where(.ez-arrow--both)::before{content:"\\2195"}:where(.ez-arrow--right)::before{content:"\\2192"}:where(.ez-arrow--down)::before{content:"\\2193"}',
  ':where(.ez-stat){gap:.15rem}:where(.ez-stat>strong,.ez-stat>b){font-size:1.5em;line-height:1.2;font-variant-numeric:tabular-nums;color:var(--ez-ink)}:where(.ez-stat>small,.ez-stat>span){color:var(--ez-ink-soft)}',
  ':where(.ez-chip){display:inline-flex;align-items:center;gap:.3rem;max-width:100%;padding:.2rem .6rem;border:1px solid color-mix(in srgb,var(--ez-tone,var(--ez-border)) 30%,var(--ez-border));border-radius:999px;background:color-mix(in srgb,var(--ez-tone,var(--ez-surface-hover)) 11%,var(--ez-surface));color:var(--ez-ink);font-size:.82em;line-height:1.4}',
  ':where(.ez-callout){display:flex;align-items:flex-start;gap:.5rem;padding:.75rem .875rem;border:1px solid var(--ez-border);border-left:3px solid var(--ez-tone,var(--ez-accent));border-radius:10px;background:color-mix(in srgb,var(--ez-tone,var(--ez-accent)) 9%,var(--ez-surface))}',
  ':where(.ez-table){width:100%;border-collapse:collapse;font-size:.875em}',
  ':where(.ez-table th,.ez-table td){padding:.4rem .55rem;border:0;border-bottom:1px solid var(--ez-border);text-align:left;vertical-align:top}',
  ':where(.ez-table th){color:var(--ez-ink-soft);font-weight:600}',
  ':where(.ez-kv){display:grid;grid-template-columns:fit-content(42%) minmax(0,1fr);gap:.35rem .75rem;margin:0}:where(.ez-kv>dt){color:var(--ez-ink-soft);overflow-wrap:break-word}:where(.ez-kv>dd){margin:0}',
  ':where(.ez-control){gap:.3rem;padding:.5rem 0}:where(.ez-control>label){display:flex;flex-wrap:wrap;justify-content:space-between;gap:.5rem;color:var(--ez-ink-soft)}',
  ':where(input[type="range"]){width:100%;margin:.25rem 0;accent-color:var(--ez-accent)}',
  ':where(button){font:inherit;color:var(--ez-ink);background:var(--ez-surface-hover);border:1px solid var(--ez-border-strong);border-radius:8px;padding:.375rem .75rem;cursor:pointer;accent-color:var(--ez-accent)}',
  ':where(button:hover){background:var(--ez-accent-surface)}',
  ':where(button,input,select,summary):focus-visible{outline:2px solid var(--ez-accent);outline-offset:2px}',
  ':where(output){font-weight:600;font-variant-numeric:tabular-nums;color:var(--ez-ink);accent-color:var(--ez-accent)}',
  ':where(.ez-i){width:1.125em;height:1.125em;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;flex:none;vertical-align:-.2em}',
].join('');

export const VISUAL_KIT_STYLE = `<style data-ez-kit="${VISUAL_KIT_VERSION}">${VISUAL_KIT_CSS}</style>`;

// BEGIN GENERATED ICONS: node scripts/generate-visual-icons.mjs
/** Ids of the kit's icons, each the Lucide icon named beside it. A visual draws one with `<use href="#i-<id>"/>`. */
export const VISUAL_ICON_IDS = ['user', 'cpu', 'memory', 'disk', 'gpu', 'server', 'database', 'cloud', 'lock', 'key', 'app', 'phone', 'laptop', 'network', 'file', 'folder', 'gear', 'bolt', 'clock', 'chart', 'check', 'warn', 'arrow', 'bot'] as const;
export type VisualIconId = (typeof VISUAL_ICON_IDS)[number];

/** Lucide v0.468.0 (ISC licence, © Lucide Contributors), 24 × 24, copied from `lucide-react`. */
const ICON_SHAPES: Record<VisualIconId, string> = {
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>', // user
  cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>', // cpu
  memory: '<path d="M6 19v-3"/><path d="M10 19v-3"/><path d="M14 19v-3"/><path d="M18 19v-3"/><path d="M8 11V9"/><path d="M16 11V9"/><path d="M12 11V9"/><path d="M2 15h20"/><path d="M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v1.1a2 2 0 0 0 0 3.837V17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5.1a2 2 0 0 0 0-3.837Z"/>', // memory-stick
  disk: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>', // hard-drive
  gpu: '<path d="M18 12h2"/><path d="M18 16h2"/><path d="M18 20h2"/><path d="M18 4h2"/><path d="M18 8h2"/><path d="M4 12h2"/><path d="M4 16h2"/><path d="M4 20h2"/><path d="M4 4h2"/><path d="M4 8h2"/><path d="M8 2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2h-1.5c-.276 0-.494.227-.562.495a2 2 0 0 1-3.876 0C9.994 2.227 9.776 2 9.5 2z"/>', // microchip
  server: '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>', // server
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>', // database
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>', // cloud
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>', // lock
  key: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>', // key-round
  app: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4"/><path d="M2 8h20"/><path d="M6 4v4"/>', // app-window
  phone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>', // smartphone
  laptop: '<path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"/>', // laptop
  network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>', // network
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>', // file-text
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>', // folder
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>', // settings
  bolt: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>', // zap
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>', // clock
  chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>', // bar-chart-3
  check: '<path d="M20 6 9 17l-5-5"/>', // check
  warn: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>', // triangle-alert
  arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>', // arrow-right
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>', // bot
};
// END GENERATED ICONS

/** Hidden symbols, one per icon, appended after the visual's markup so `document.querySelector('svg')` hits the visual's own SVG first. */
export const VISUAL_ICON_SPRITE = '<svg class="ez-sprite" aria-hidden="true" focusable="false" style="position:absolute;width:0;height:0;overflow:hidden"><defs>'
  + VISUAL_ICON_IDS.map(id => `<symbol id="i-${id}" viewBox="0 0 24 24">${ICON_SHAPES[id]}</symbol>`).join('')
  + '</defs></svg>';

/** Series colors, at least 4.5:1 against the visual's background in each theme. */
export const VISUAL_CHART_PALETTE: Record<VisualTheme, readonly string[]> = {
  light: ['#5e6ad2', '#0f7f74', '#b8561b', '#b0377a', '#2f7a3a'],
  dark: ['#8b93f0', '#4fc7b7', '#f0a35e', '#e88bb8', '#7cc58a'],
};

/**
 * Runs right after Chart.js: text, grid, tooltip and legend follow the theme, and a dataset without colors (neither on
 * the dataset nor on chart or element options) takes the palette, one color per dataset, or one per slice for pie,
 * doughnut and polar area charts.
 */
export function chartThemeDefaultsScript(theme: VisualTheme, tokens: VisualThemeTokens): string {
  const palette = JSON.stringify(VISUAL_CHART_PALETTE[theme]);
  const value = (name: keyof VisualThemeTokens) => JSON.stringify(tokens[name]);
  return `(function(){if(typeof Chart==='undefined')return;
var d=Chart.defaults,p=${palette};
d.color=${value('ink')};d.borderColor=${value('border')};d.backgroundColor=p[0];d.font.family=${JSON.stringify(VISUAL_FONT_FAMILY)};
d.scale.grid.color=${value('border')};d.scale.ticks.color=${value('ink-soft')};
if(d.scales&&d.scales.radialLinear){d.scales.radialLinear.angleLines.color=${value('border')};d.scales.radialLinear.pointLabels.color=${value('ink')};d.scales.radialLinear.ticks.backdropColor='transparent';}
var t=d.plugins.tooltip;t.backgroundColor=${value('surface-hover')};t.titleColor=${value('ink')};t.bodyColor=${value('ink')};t.footerColor=${value('ink-soft')};t.borderColor=${value('border-strong')};t.borderWidth=1;
d.plugins.legend.labels.color=${value('ink')};d.plugins.title.color=${value('ink')};d.plugins.subtitle.color=${value('ink-soft')};
if(d.plugins.colors)d.plugins.colors.enabled=false;
var slices={pie:1,doughnut:1,polarArea:1};
var elKey={bar:'bar',line:'line',radar:'line',pie:'arc',doughnut:'arc',polarArea:'arc',scatter:'point',bubble:'point'};
Chart.register({id:'ezPalette',beforeUpdate:function(chart){var cfg=chart.config||{},data=cfg.data;if(!data||!data.datasets)return;
var opts=cfg.options||{},els=opts.elements||{},dsMap=opts.datasets||{};
data.datasets.forEach(function(s,i){var type=s.type||cfg.type,eo=(elKey[type]&&els[elKey[type]])||{},dso=dsMap[type]||{};
var hasBg=s.backgroundColor!==undefined||opts.backgroundColor!==undefined||eo.backgroundColor!==undefined||dso.backgroundColor!==undefined;
var hasBorder=s.borderColor!==undefined||opts.borderColor!==undefined||eo.borderColor!==undefined||dso.borderColor!==undefined;
var hasPointBg=s.pointBackgroundColor!==undefined||opts.backgroundColor!==undefined||(els.point&&els.point.backgroundColor!==undefined)||dso.pointBackgroundColor!==undefined;
if(slices[type]){var n=(s.data&&s.data.length)||1,c=[];for(var k=0;k<n;k++)c.push(p[k%p.length]);if(!hasBg)s.backgroundColor=c;if(!hasBorder)s.borderColor=${value('surface')};}
else{var color=p[i%p.length];if(!hasBorder)s.borderColor=color;if(!hasBg)s.backgroundColor=type==='line'||type==='radar'?color+'33':color;if(!hasPointBg&&(type==='line'||type==='radar'))s.pointBackgroundColor=color;}});}});
})();`;
}

/** Mermaid's `base` theme, the only one that takes variables, drawn with the visual's tokens. */
export function mermaidThemeVariables(theme: VisualTheme, tokens: VisualThemeTokens): Record<string, string | boolean> {
  const palette = VISUAL_CHART_PALETTE[theme];
  const branchInk = theme === 'dark' ? '#0b0b0c' : '#ffffff';
  const gitVars: Record<string, string> = {};
  for (let i = 0; i < 8; i += 1) {
    gitVars[`git${i}`] = palette[i % palette.length]!;
    gitVars[`gitBranchLabel${i}`] = branchInk;
  }
  return {
    darkMode: theme === 'dark',
    fontFamily: VISUAL_FONT_FAMILY,
    background: tokens.surface,
    primaryColor: tokens['accent-surface'],
    primaryTextColor: tokens.ink,
    primaryBorderColor: tokens.accent,
    secondaryColor: tokens['surface-hover'],
    secondaryTextColor: tokens.ink,
    secondaryBorderColor: tokens['border-strong'],
    tertiaryColor: tokens.surface,
    tertiaryTextColor: tokens.ink,
    tertiaryBorderColor: tokens.border,
    mainBkg: tokens['accent-surface'],
    nodeBorder: tokens.accent,
    nodeTextColor: tokens.ink,
    textColor: tokens.ink,
    titleColor: tokens.ink,
    lineColor: tokens['ink-soft'],
    clusterBkg: tokens['surface-hover'],
    clusterBorder: tokens.border,
    edgeLabelBackground: tokens.surface,
    noteBkgColor: tokens['surface-hover'],
    noteTextColor: tokens.ink,
    noteBorderColor: tokens['border-strong'],
    actorBkg: tokens['accent-surface'],
    actorBorder: tokens.accent,
    actorTextColor: tokens.ink,
    actorLineColor: tokens['ink-soft'],
    signalColor: tokens['ink-soft'],
    signalTextColor: tokens.ink,
    labelBoxBkgColor: tokens['surface-hover'],
    labelBoxBorderColor: tokens['border-strong'],
    labelTextColor: tokens.ink,
    loopTextColor: tokens.ink,
    activationBkgColor: tokens['surface-hover'],
    activationBorderColor: tokens['border-strong'],
    sequenceNumberColor: tokens.surface,
    commitLabelColor: tokens.ink,
    commitLabelBackground: tokens.surface,
    ...gitVars,
  };
}
