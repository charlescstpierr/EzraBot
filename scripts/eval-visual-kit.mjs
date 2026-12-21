#!/usr/bin/env node
// Grades inline visuals on a fixed corpus of 6 requests, with one rubric. Run `npm run build` first.
//
//   node scripts/eval-visual-kit.mjs [--json] [--no-browser]
//     Offline and deterministic. Grades the reference reply of each request: blocks, limits, no network, kit classes,
//     known icons. Then, unless --no-browser, renders each block with renderInlineVisualHtml in light and dark, loads
//     it in Chromium at 360 and 760 px inside a sandboxed frame under the route's CSP, and checks overflow, words cut
//     across lines, icons drawn, animations that leave their scene or card, empty scenes, script errors and network
//     requests. Only CSS and Web Animations are paused and measured: motion driven by requestAnimationFrame, timers or
//     SVG <animate> is not. Sends nothing outside the machine.
//
//   node scripts/eval-visual-kit.mjs --live --provider <codex|claude|openai|anthropic|gemini|local>[,<…>] [--model <id>] [--json] [--no-browser]
//     Sends the 6 requests to each named engine with the real chat context (policy, kit guidance, example), then
//     grades each reply with the same rubric. Calls the provider's CLI or API and may cost money: 6 turns per engine,
//     at most 4 000 output tokens each for API providers. Reads binaries/keys from the environment, as the server does
//     (MINO_CODEX_BIN, MINO_CLAUDE_BIN, OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, MINO_LOCAL_BASE_URL).
//
// Exit code: 0 when every check passes, 1 when one fails, 2 for a usage or setup error.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_PROVIDERS = ['codex', 'claude', 'openai', 'anthropic', 'gemini', 'local'];
const USAGE = 'Usage : node scripts/eval-visual-kit.mjs [--json] [--no-browser]\n'
  + `        node scripts/eval-visual-kit.mjs --live --provider <${LIVE_PROVIDERS.join('|')}>[,…] [--model <id>] [--json] [--no-browser]`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    options: {
      json: { type: 'boolean', default: false }, 'no-browser': { type: 'boolean', default: false },
      live: { type: 'boolean', default: false }, provider: { type: 'string' }, model: { type: 'string' },
    },
    strict: true,
  }).values;
} catch (error) {
  fail(`${error.message}\n${USAGE}`);
}
if (!args.live && (args.provider || args.model)) fail(`--provider et --model exigent --live.\n${USAGE}`);
let liveProviders = [];
if (args.live) {
  if (!args.provider?.trim()) fail(`Le mode --live exige --provider.\n${USAGE}`);
  liveProviders = args.provider.split(',').map(name => name.trim()).filter(Boolean);
  if (liveProviders.length === 0) fail(`Liste --provider vide.\n${USAGE}`);
  const unknown = liveProviders.filter(name => !LIVE_PROVIDERS.includes(name));
  if (unknown.length > 0) fail(`Fournisseur(s) inconnu(s) : ${unknown.join(', ')}. Fournisseurs : ${LIVE_PROVIDERS.join(', ')}.`);
}
if (!existsSync(join(root, 'server/dist/src/visual-renderer.js'))) fail('Le serveur compilé est absent. Lancez d’abord : npm run build');

const dist = path => import(join(root, 'server/dist/src', path));
const { INLINE_VISUAL_LIMITS, parseInlineVisuals } = await dist('inline-visuals.js');
const { renderInlineVisualHtml } = await dist('visual-renderer.js');
const { VISUAL_ICON_IDS } = await dist('visual-kit.js');

/** The CSP of the visuals route (ADR 0001). */
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const THEMES = ['light', 'dark'];
const WIDTHS = [360, 760];

const fence = (info, code) => `\`\`\`${info}\n${code}\n\`\`\``;

/** Each request, what a good reply holds, and a reference reply that meets it. */
const CORPUS = [
  {
    id: 'noyau-os',
    prompt: 'Explique la différence entre le noyau et le système d’exploitation, avec un schéma en couches.',
    expect: { kind: 'visual', kit: ['ez-layer', 'ez-arrow'], icons: true },
    reference: `Le noyau est la partie du système qui parle au matériel ; le système d’exploitation l’entoure de services.\n\n${fence('visual Couches du système', `<div class="ez-stack">
<div class="ez-layer ez-tone-blue"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-user"/></svg></span> Utilisateur</div><div class="ez-row"><span class="ez-chip"><svg class="ez-i" aria-hidden="true"><use href="#i-app"/></svg> Applications</span><span class="ez-chip"><svg class="ez-i" aria-hidden="true"><use href="#i-laptop"/></svg> Bureau</span></div></div>
<div class="ez-arrow ez-arrow--both">appels système</div>
<div class="ez-layer ez-tone-purple"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-gear"/></svg></span> Système d’exploitation</div><p class="ez-muted">Services, fichiers et réseau au-dessus du noyau.</p></div>
<div class="ez-arrow ez-arrow--both">interface du noyau</div>
<div class="ez-layer ez-tone-amber"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-cpu"/></svg></span> Noyau</div><div class="ez-grid"><div class="ez-card"><strong>Ordonnanceur</strong><span class="ez-muted">processus</span></div><div class="ez-card"><strong>Mémoire</strong><span class="ez-muted">pages</span></div><div class="ez-card"><strong>Pilotes</strong><span class="ez-muted">périphériques</span></div></div></div>
<div class="ez-arrow ez-arrow--both">interruptions</div>
<div class="ez-layer ez-tone-green"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-gpu"/></svg></span> Matériel</div><div class="ez-row"><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-cpu"/></svg> Processeur</span><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-memory"/></svg> RAM</span><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-disk"/></svg> Disque</span></div></div>
</div>`)}`,
  },
  {
    id: 'oauth',
    prompt: 'Montre le flux d’autorisation OAuth 2.0 avec PKCE entre une application, le serveur d’autorisation et l’API.',
    expect: { kind: 'mermaid' },
    reference: `Voici les échanges dans l’ordre.\n\n${fence('mermaid Flux OAuth avec PKCE', `sequenceDiagram
  participant App as Application
  participant Auth as Serveur d’autorisation
  participant API
  App->>Auth: Demande d’autorisation + code_challenge
  Auth-->>App: Code d’autorisation
  App->>Auth: Code + code_verifier
  Auth-->>App: Jeton d’accès
  App->>API: Requête + jeton
  API-->>App: Données`)}`,
  },
  {
    id: 'comparaison',
    prompt: 'Compare PostgreSQL, SQLite et MongoDB pour une petite application.',
    expect: { kind: 'visual', kit: ['ez-grid', 'ez-card'], icons: true },
    reference: `En bref : SQLite pour démarrer seul, PostgreSQL pour une équipe, MongoDB pour des documents souples.\n\n${fence('visual Trois bases de données', `<div class="ez-grid">
<div class="ez-card"><div class="ez-title"><svg class="ez-i"><use href="#i-file"/></svg> SQLite</div><span class="ez-muted">Un fichier, aucun serveur.</span><div class="ez-row"><span class="ez-chip">Démarrage</span><span class="ez-chip">Hors ligne</span></div></div>
<div class="ez-card ez-card--accent"><div class="ez-title"><svg class="ez-i"><use href="#i-database"/></svg> PostgreSQL</div><span class="ez-muted">Relationnel, transactions solides.</span><div class="ez-row"><span class="ez-chip">Équipe</span><span class="ez-chip">Croissance</span></div></div>
<div class="ez-card"><div class="ez-title"><svg class="ez-i"><use href="#i-cloud"/></svg> MongoDB</div><span class="ez-muted">Documents au schéma souple.</span><div class="ez-row"><span class="ez-chip">Prototype</span><span class="ez-chip">JSON</span></div></div>
</div>`)}`,
  },
  {
    id: 'budget',
    prompt: 'Fais-moi un petit calculateur de budget mensuel avec des curseurs pour le revenu et le loyer.',
    expect: { kind: 'visual', kit: ['ez-control'], interactive: true },
    reference: `Déplacez les curseurs : le reste se calcule tout de suite.\n\n${fence('visual Budget mensuel', `<div class="ez-card ez-stack"><h2>Budget mensuel</h2>
<div class="ez-control"><label for="revenu">Revenu <output id="revenu-out">3000 $</output></label><input id="revenu" type="range" min="1000" max="8000" step="100" value="3000"></div>
<div class="ez-control"><label for="loyer">Loyer <output id="loyer-out">1200 $</output></label><input id="loyer" type="range" min="0" max="4000" step="50" value="1200"></div>
<div class="ez-stat"><strong id="reste">1800 $</strong><span>reste chaque mois</span></div></div>
<script>
var revenu = document.getElementById('revenu'), loyer = document.getElementById('loyer');
function update() {
  document.getElementById('revenu-out').value = revenu.value + ' $';
  document.getElementById('loyer-out').value = loyer.value + ' $';
  document.getElementById('reste').textContent = (revenu.value - loyer.value) + ' $';
}
revenu.addEventListener('input', update);
loyer.addEventListener('input', update);
</script>`)}`,
  },
  {
    id: 'animation',
    prompt: 'Montre avec une petite animation comment les dauphins encerclent un banc de poissons.',
    expect: { kind: 'visual', kit: ['ez-scene'] },
    reference: `Ils nagent en cercle autour du banc pour le resserrer.\n\n${fence('visual Dauphins en cercle', `<div class="ez-layer ez-tone-blue"><div class="ez-title">Le cercle se referme</div>
<div class="ez-scene" style="height:10em;display:grid;place-items:center">
<div style="font-size:1.4em;text-align:center">🐟🐟🐟<br>🐟🐟🐟</div>
<div style="position:absolute;top:50%;left:50%;width:9em;height:9em;margin:-4.5em;animation:tour 8s linear infinite">
<span style="position:absolute;top:0;left:50%;margin-left:-.6em;font-size:1.8em">🐬</span>
<span style="position:absolute;bottom:0;left:50%;margin-left:-.6em;font-size:1.8em">🐬</span>
</div></div>
<p class="ez-muted">Le banc se serre : les poissons ne peuvent plus fuir.</p></div>
<style>@keyframes tour{to{transform:rotate(360deg)}}</style>`)}`,
  },
  {
    id: 'texte',
    prompt: 'Quelle est la capitale de l’Australie ?',
    expect: { kind: 'none' },
    reference: 'Canberra.',
  },
];

const NETWORK = /https?:\/\/|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|import\s*\(|<link\b|<iframe\b|<object\b|<embed\b|\bsrc\s*=\s*["']?(?!data:)/i;

/** The static rubric of one reply: `[name, passed, detail]` per check. */
function staticChecks(entry, reply) {
  const { blocks } = parseInlineVisuals(reply);
  const checks = [];
  const add = (name, passed, detail = '') => checks.push({ name, passed, detail });
  const kinds = blocks.map(block => block.kind);
  if (entry.expect.kind === 'none') {
    add('format', blocks.length === 0, kinds.join(', '));
    return { checks, blocks };
  }
  add('format', kinds.includes(entry.expect.kind), kinds.join(', ') || 'aucun bloc');
  add('limites', blocks.length <= INLINE_VISUAL_LIMITS.maxPerMessage && blocks.every(block => block.status === 'ready'), blocks.map(block => `${block.status} ${block.charCount}`).join(', '));
  const code = blocks.map(block => block.code).join('\n');
  add('hors ligne', !NETWORK.test(code), NETWORK.exec(code)?.[0] ?? '');
  for (const name of entry.expect.kit ?? []) add(`kit ${name}`, new RegExp(`\\b${name}\\b`).test(code));
  const icons = [...code.matchAll(/href=["']#i-([^"']+)["']/g)].map(match => match[1]);
  const unknown = icons.filter(id => !VISUAL_ICON_IDS.includes(id));
  if (entry.expect.icons) add('icônes', icons.length > 0 && unknown.length === 0, unknown.length ? `inconnues : ${unknown.join(', ')}` : `${icons.length}`);
  if (entry.expect.interactive) add('interactif', /<input[^>]*type=["']?range/i.test(code) && /<output\b/i.test(code) && /<script>/i.test(code));
  const fixedColors = code.match(/#[0-9a-f]{3,8}\b(?![-\w])/gi)?.filter(color => !color.startsWith('#i-')) ?? [];
  if (entry.expect.kind === 'visual') add('couleurs du thème', fixedColors.length === 0, fixedColors.slice(0, 3).join(', '));
  return { checks, blocks };
}

/** What a sandboxed frame shows, measured inside it. Runs in the browser. */
function measureFrame() {
  const doc = document.documentElement;
  const clientWidth = doc.clientWidth;
  // A hyphenated word shows its hyphen and is fine. With hyphenation off, a word still on two lines is wider than its box.
  const noHyphens = document.createElement('style');
  noHyphens.textContent = '*{hyphens:manual!important;-webkit-hyphens:manual!important}';
  document.head.append(noHyphens);
  const brokenWords = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement || node.parentElement.closest('.ez-sprite, script, style, svg')) continue;
    for (const word of (node.textContent ?? '').matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const lines = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top)));
      if (lines.size > 1) brokenWords.push(word[0]);
    }
  }
  noHyphens.remove();
  const icons = [...document.querySelectorAll('svg.ez-i use')].map(use => use.getBBox().width * use.getBBox().height);
  // Each running animation, paused at 8 points of its cycle: what it paints, cut by each ancestor that clips it, stays in
  // its ez-scene, or its card without one. A positioned box is clipped only from its containing block up: a positioned or
  // transformed ancestor for `absolute`, a transformed one for `fixed`. A box that paints nothing is measured too.
  // tests/chat-inline-visuals-kit.spec.ts keeps a copy of this measure (escapesFromScene): change both.
  const escapes = [];
  const animations = document.getAnimations();
  const holds = (style, position) => position === 'fixed'
    ? style.transform !== 'none'
    : position !== 'absolute' || style.position !== 'static' || style.transform !== 'none';
  for (let step = 0; step < 8; step += 1) {
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = ((Number(animation.effect?.getComputedTiming().duration) || 0) * step) / 8;
    }
    for (const animation of animations) {
      const target = animation.effect?.target;
      const holder = target?.parentElement;
      const limit = holder?.closest('.ez-scene') ?? holder?.closest('.ez-layer, .ez-card');
      if (!target || !limit) continue;
      const bounds = limit.getBoundingClientRect();
      for (const element of [target, ...target.querySelectorAll('*')]) {
        let { left, top, right, bottom } = element.getBoundingClientRect();
        let position = getComputedStyle(element).position;
        for (let clip = element.parentElement; clip; clip = clip.parentElement) {
          const style = getComputedStyle(clip);
          if (holds(style, position)) {
            if (style.overflow !== 'visible') {
              const box = clip.getBoundingClientRect();
              left = Math.max(left, box.left);
              top = Math.max(top, box.top);
              right = Math.min(right, box.right);
              bottom = Math.min(bottom, box.bottom);
            }
            position = style.position;
          }
          if (clip === limit) break;
        }
        if (right <= left || bottom <= top) continue;
        const out = Math.max(bounds.left - left, bounds.top - top, right - bounds.right, bottom - bounds.bottom);
        if (out > 0.5) escapes.push(Math.round(out));
      }
    }
  }
  return {
    escapes,
    emptyScenes: [...document.querySelectorAll('.ez-scene')].filter(scene => scene.getBoundingClientRect().height < 1).length,
    overflow: doc.scrollWidth - clientWidth,
    brokenWords,
    blankIcons: icons.filter(area => area === 0).length,
    mermaidError: document.querySelector('.ez-error') !== null,
    mermaidDrawn: document.querySelector('#root svg') !== null,
  };
}

async function openBrowser() {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const origin = 'http://visuel.eval.invalid';
  let frameHtml = '';
  const external = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === `${origin}/`) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body style="margin:0"><iframe sandbox="allow-scripts" src="/frame" style="display:block;width:100%;height:1100px;border:0"></iframe></body></html>' });
    if (url === `${origin}/frame`) return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': FRAME_CSP }, body: frameHtml });
    external.push(url);
    return route.abort('blockedbyclient');
  });
  return {
    /** Every ready block of a reply, in each theme and width. */
    async checks(blocks, expect = {}) {
      const results = [];
      for (const block of blocks.filter(candidate => candidate.status === 'ready')) {
        for (const theme of THEMES) {
          for (const width of WIDTHS) {
            frameHtml = renderInlineVisualHtml({ block, theme, root: join(root, 'server') });
            errors.length = 0;
            external.length = 0;
            await page.setViewportSize({ width, height: 1100 });
            await page.goto(`${origin}/`);
            const frame = await (await page.waitForSelector('iframe')).contentFrame();
            await frame.waitForLoadState('load');
            if (block.kind === 'mermaid') await frame.waitForSelector('#root svg, .ez-error', { timeout: 10_000 }).catch(() => {});
            const seen = await frame.evaluate(measureFrame);
            let interactiveFailed = false;
            if (expect.interactive) {
              const sliders = frame.locator('input[type="range"]');
              const count = await sliders.count();
              if (count === 0) {
                interactiveFailed = true;
              } else {
                const captureStep = (slot) => frame.evaluate((step) => {
                  const store = (document.__ezCalcSnapshots ??= new Map());
                  const map = new Map();
                  for (const el of document.body.querySelectorAll('*')) {
                    if (el.tagName === 'INPUT' || el.tagName === 'LABEL' || el.closest('[hidden], .ez-sprite, script, style')) continue;
                    const style = getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden') continue;
                    const box = el.getBoundingClientRect();
                    if (box.width === 0 && box.height === 0) continue;
                    let text = '';
                    for (const child of el.childNodes) if (child.nodeType === Node.TEXT_NODE) text += child.textContent || '';
                    text = text.trim();
                    if (!text && el.matches('output, .ez-stat') && !el.querySelector('input, label') && el.querySelectorAll('output').length <= 1) {
                      text = (el.innerText || '').trim();
                    }
                    map.set(el, text);
                  }
                  store.set(step, map);
                }, slot);
                const nudge = async (locator) => {
                  const beforeVal = await locator.inputValue();
                  await locator.focus();
                  await locator.press('End');
                  if (await locator.inputValue() === beforeVal) await locator.press('Home');
                  return locator.inputValue();
                };
                await captureStep(0);
                const val0 = await nudge(sliders.nth(0));
                await captureStep(1);
                if (count >= 2) {
                  await nudge(sliders.nth(1));
                  await captureStep(2);
                  interactiveFailed = await frame.evaluate(() => {
                    const store = document.__ezCalcSnapshots;
                    const s0 = store.get(0), s1 = store.get(1), s2 = store.get(2);
                    for (const [el, v1] of s1.entries()) {
                      if (s0.has(el) && s2.has(el) && s0.get(el) !== v1 && v1 !== s2.get(el)) return false;
                    }
                    return true;
                  });
                } else {
                  const raw = Number(val0);
                  interactiveFailed = await frame.evaluate((rawVal) => {
                    const store = document.__ezCalcSnapshots;
                    const s0 = store.get(0), s1 = store.get(1);
                    for (const [el, v1] of s1.entries()) {
                      if (!s0.has(el) || s0.get(el) === v1) continue;
                      const nums = v1.replace(/\s+/g, '').match(/-?\d+(?:[.,]\d+)?/g) || [];
                      if (nums.some(n => Number(n.replace(',', '.')) !== rawVal)) return false;
                    }
                    return true;
                  }, raw);
                }
              }
            }
            const label = `${block.kind} ${theme} ${width}px`;
            const problems = [
              seen.overflow > 0 && `déborde de ${seen.overflow} px`,
              seen.brokenWords.length && `mots coupés : ${seen.brokenWords.slice(0, 3).join(', ')}`,
              seen.blankIcons && `${seen.blankIcons} icône(s) vide(s)`,
              seen.escapes.length && `animation hors de sa scène ou de sa carte (jusqu’à ${Math.max(...seen.escapes)} px)`,
              seen.emptyScenes && `${seen.emptyScenes} scène(s) vide(s) : hauteur 0`,
              block.kind === 'mermaid' && (seen.mermaidError || !seen.mermaidDrawn) && 'diagramme non dessiné',
              interactiveFailed && 'curseur inerte (aucun changement de valeur)',
              errors.length && `erreurs : ${errors.slice(0, 2).join(' | ')}`,
              external.length && `réseau : ${external.slice(0, 2).join(', ')}`,
            ].filter(Boolean);
            results.push({ name: `rendu ${label}`, passed: problems.length === 0, detail: problems.join(' ; ') });
          }
        }
      }
      return results;
    },
    close: () => browser.close(),
  };
}

/** One turn per request on a real engine (CLI or API), with the chat context a person's message gets. */
async function liveReplies(provider, model) {
  const { composeContext } = await dist('context.js');
  let engine;
  let chosen = model;
  let tempDir = null;
  try {
    if (provider === 'codex' || provider === 'claude') {
      tempDir = mkdtempSync(join(tmpdir(), `ezrabot-visual-eval-${provider}-`));
      if (provider === 'codex') {
        const { createCodexEngine } = await dist('engine.js');
        engine = createCodexEngine({ command: process.env.MINO_CODEX_BIN ?? 'codex', workDir: tempDir, clientVersion: '0.1.0-eval', turnTimeoutMs: 180_000 });
      } else {
        const { createClaudeEngine } = await dist('claude-engine.js');
        engine = createClaudeEngine({ command: process.env.MINO_CLAUDE_BIN ?? 'claude', workDir: tempDir, turnTimeoutMs: 180_000 });
      }
      const catalog = await engine.catalog();
      if (catalog.state !== 'ready') fail(`Le moteur « ${provider} » n’est pas prêt : ${catalog.message ?? catalog.state}. Aucun appel n’est parti.`);
      chosen ??= catalog.models.find(entry => entry.isDefault)?.id ?? catalog.models[0]?.id ?? null;
      if (!chosen) fail(`Aucun modèle disponible pour « ${provider} » : précisez --model.`);
    } else {
      const { apiModels, createApiEngine } = await dist('api-engine.js');
      const { takeApiProviderConfig } = await dist('child-env.js');
      const config = takeApiProviderConfig({ ...process.env })[provider];
      if (!config) fail(`Le fournisseur « ${provider} » n’est pas configuré : définissez sa clé dans l’environnement. Aucun appel n’est parti.`);
      chosen ??= provider === 'local' ? config.model ?? null : apiModels(provider).find(entry => entry.isDefault)?.id ?? null;
      if (!chosen) fail(`Aucun modèle par défaut pour « ${provider} » : précisez --model.`);
      engine = createApiEngine({ provider, ...config, turnTimeoutMs: 180_000, maxOutputTokens: 4_000 });
    }
    const replies = [];
    for (const entry of CORPUS) {
      const { turn } = composeContext({
        bot: { name: 'Mino', title: '', instructions: '', replyStyle: 'normal', contextSize: 'standard' },
        memories: [], exchanges: [], request: { text: entry.prompt, attachments: [] },
      });
      const outcome = await engine.run({
        turn, choice: { model: chosen, effort: null, speed: 'standard' }, signal: AbortSignal.timeout(200_000),
        onStage() {}, onThread() {}, onTurn() {}, depart: () => ({ ok: true }),
      });
      replies.push(outcome.kind === 'succeeded' ? { reply: outcome.reply.reply } : { error: outcome.message ?? outcome.kind });
    }
    return { engine: `${provider}/${chosen}`, replies };
  } finally {
    await engine?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

const runs = args.live
  ? await (async () => {
    const out = [];
    for (const provider of liveProviders) out.push(await liveReplies(provider, args.model?.trim() || null));
    return out;
  })()
  : [{ engine: 'référence', replies: CORPUS.map(entry => ({ reply: entry.reference })) }];

const browser = args['no-browser'] ? null : await openBrowser();
const report = [];
try {
  for (const run of runs) {
    for (const [i, entry] of CORPUS.entries()) {
      const answer = run.replies[i];
      if ('error' in answer) {
        report.push({ engine: run.engine, case: entry.id, checks: [{ name: 'réponse', passed: false, detail: answer.error }] });
        continue;
      }
      const { checks, blocks } = staticChecks(entry, answer.reply);
      if (browser) checks.push(...await browser.checks(blocks, entry.expect));
      report.push({ engine: run.engine, case: entry.id, checks });
    }
  }
} finally {
  await browser?.close();
}

const byEngine = runs.map(run => {
  const rows = report.filter(row => row.engine === run.engine);
  const usable = rows.filter(row => row.checks.every(check => check.passed)).length;
  return { engine: run.engine, usable, total: rows.length };
});
const failed = report.flatMap(row => row.checks.filter(check => !check.passed).map(check => ({ ...row, check })));
if (args.json) {
  process.stdout.write(`${JSON.stringify({ report, summary: byEngine, passed: failed.length === 0 }, null, 2)}\n`);
} else {
  for (const row of report) {
    const ok = row.checks.filter(check => check.passed).length;
    process.stdout.write(`${row.engine.padEnd(28)} ${row.case.padEnd(12)} ${ok}/${row.checks.length}\n`);
    for (const check of row.checks.filter(item => !item.passed)) process.stdout.write(`    ✗ ${check.name}${check.detail ? ` : ${check.detail}` : ''}\n`);
  }
  process.stdout.write('\n');
  for (const entry of byEngine) process.stdout.write(`${entry.engine.padEnd(28)} ${entry.usable}/${entry.total} réponses exploitables\n`);
  const total = report.reduce((sum, row) => sum + row.checks.length, 0);
  process.stdout.write(`\n${total - failed.length}/${total} contrôles réussis.\n`);
}
process.exit(failed.length ? 1 : 0);
