import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DEFAULT_POLICY, withApiCapabilities } from '../server/dist/src/admission.js';
import { apiModels, createApiEngine } from '../server/dist/src/api-engine.js';
import { API_PROVIDER_ENV, ApiProviderConfigError, takeApiProviderConfig } from '../server/dist/src/child-env.js';
import { MODEL_ID } from '../server/dist/src/protocol.js';
import { openStore } from '../server/dist/src/store.js';
import { createActionDesk } from '../server/dist/src/tool-desk.js';
import { createWorker } from '../server/dist/src/worker.js';
import LIVE_CASES from './cases/live.mjs';
import { formatTable, runEvals, toMarkdown } from './lib/harness.mjs';
import { MASCOTS, ok, rid, rows } from './lib/server.mjs';

export { LIVE_CASES, MODEL_ID };
export const LIVE_PROVIDERS = ['openai', 'anthropic', 'gemini', 'local'];
export const DEFAULT_MAX_USD = 0.25;
/** A real model answers in seconds, sometimes a minute: a live case gets more time than a deterministic one. */
export const LIVE_CASE_TIMEOUT_MS = 180_000;
const TURN_TIMEOUT_MS = 120_000;
/** Enough for a short structured reply, far below a cost surprise. */
const MAX_OUTPUT_TOKENS = 2_000;

/** The variable that turns a provider on. `local` needs its address; the others their key. */
export const requiredVariable = provider => (provider === 'local' ? 'MINO_LOCAL_BASE_URL' : API_PROVIDER_ENV[provider].key);

/**
 * Reads the provider's settings from `env` and removes every provider variable from it, as the server does.
 * Returns `{ config }`, or `{ error }` with a French message that names the variable but never its value.
 */
export function liveProviderConfig(env, provider) {
  let providers;
  try {
    providers = takeApiProviderConfig(env);
  } catch (error) {
    if (error instanceof ApiProviderConfigError) return { error: `Configuration du fournisseur invalide : ${error.message}` };
    throw error;
  }
  const config = providers[provider];
  if (!config) return { error: `Le fournisseur « ${provider} » n’est pas configuré. Définissez ${requiredVariable(provider)} dans l’environnement, puis relancez. Aucun appel n’est parti.` };
  return { config };
}

const blankMetrics = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, costUsdMicros: 0, unknownUsageCount: 0, unknownCostCount: 0, models: [] });

/**
 * EzraBot's real chat path in a folder the case owns: a store on `provider` only, the provider's API engine,
 * the action desk (with `mcp` read tools when given) and the worker. Everything is closed after the case;
 * then the case's `usage_ledger` rows are added to `metrics`.
 */
function openRig(context, live, metrics, options = {}) {
  const dir = context.tempDir('live');
  const path = join(dir, 'mino.sqlite');
  const { provider } = live;
  let desk = null;
  const store = openStore({
    path, mascots: MASCOTS,
    policy: withApiCapabilities(DEFAULT_POLICY, [provider]),
    engines: { default: provider, configured: [provider], tools: [provider] },
    readTools: () => desk?.readTools() ?? [],
  });
  const engine = createApiEngine({ provider, ...live.config, turnTimeoutMs: TURN_TIMEOUT_MS, maxOutputTokens: MAX_OUTPUT_TOKENS });
  // `port` only builds the address of a Composio connection page: without a Composio provider it is never used.
  desk = createActionDesk({ store, provider: null, port: 0, wake: () => worker.kick(), mcp: options.mcp ?? null, closeGraceMs: 50 });
  const worker = createWorker({ store, engines: { chat: engine, doc: engine }, tools: desk });
  let closing = null;
  const shutdown = () => (closing ??= (async () => {
    await worker.close();
    await desk.close();
    await engine.close();
    store.close();
    for (const row of rows(path, 'SELECT model, input_tokens, output_tokens, cost_usd_micros FROM usage_ledger ORDER BY seq')) {
      metrics.requests += 1;
      if (row.input_tokens === null || row.output_tokens === null) metrics.unknownUsageCount += 1;
      metrics.inputTokens += row.input_tokens ?? 0;
      metrics.outputTokens += row.output_tokens ?? 0;
      if (row.cost_usd_micros === null) metrics.unknownCostCount += 1;
      else metrics.costUsdMicros += row.cost_usd_micros;
      if (!metrics.models.includes(row.model)) metrics.models.push(row.model);
    }
  })());
  context.defer(shutdown);
  ok(store.dispatch({ type: 'bot.configure', requestId: rid(), botId: 'nova', model: live.model, effort: null, speed: 'standard', engine: provider }));

  return {
    path, store,
    /** Pins the character's instructions, as the settings page does. */
    instruct(instructions) {
      ok(store.dispatch({ type: 'bot.update', requestId: rid(), botId: 'nova', instructions }));
    },
    /** Sends one message in Nova's first conversation, waits for the real call, and returns the saved reply. */
    async ask(text) {
      const sent = ok(store.dispatch({ type: 'message.send', requestId: rid(), botId: 'nova', text, attachments: [] }));
      worker.kick();
      await worker.idle();
      const view = store.view();
      const attempt = view.works.find(work => work.id === sent.workId)?.attempt;
      assert.equal(attempt?.state, 'succeeded', `Le tour n’a pas réussi (${attempt?.state ?? 'absent'}) : ${attempt?.error ?? 'aucune erreur enregistrée'}`);
      const reply = view.messages.filter(message => message.role === 'assistant' && message.workId === sent.workId).at(-1);
      assert(reply, 'Aucune réponse enregistrée pour ce tour.');
      return { workId: sent.workId, text: reply.text, used: attempt.used };
    },
    /** Closes everything now and counts the case's usage, so the SQLite file can be read. Closing again does nothing. */
    close: shutdown,
  };
}

/**
 * Runs the live cases one after the other on one provider. Before each case, the known cost so far is compared with `maxUsd`:
 * once it is reached, the remaining cases fail without any call. Every result carries its provider, model, tokens and cost.
 */
export async function runLiveEvals({ provider, config, model = null, maxUsd = DEFAULT_MAX_USD, cases = LIVE_CASES, timeoutMs = LIVE_CASE_TIMEOUT_MS }) {
  const requestedModel = model ?? (provider === 'local' ? config.model ?? null : apiModels(provider).find(entry => entry.isDefault)?.id ?? null);
  const maxMicros = Math.round(maxUsd * 1_000_000);
  const live = { provider, config, model };
  const metricsById = new Map();
  let spent = 0;
  let budgetReached = false;
  const wrapped = cases.map(evalCase => ({
    ...evalCase,
    run(context) {
      if (spent >= maxMicros) {
        budgetReached = true;
        throw new Error(`Budget atteint : ${usd(spent)} $ dépensés pour --max-usd ${maxUsd}. Ce cas n’a fait aucun appel.`);
      }
      const metrics = blankMetrics();
      metricsById.set(evalCase.id, metrics);
      return evalCase.run(context, { open: (options = {}) => openRig(context, live, metrics, options) });
    },
  }));
  const report = await runEvals(wrapped, {
    timeoutMs,
    onResult(result) {
      const metrics = metricsById.get(result.id) ?? blankMetrics();
      spent += metrics.costUsdMicros;
      const { models, ...counts } = metrics;
      Object.assign(result, { provider, model: models.join(', ') || requestedModel, ...counts });
    },
  });
  const totals = blankMetrics();
  delete totals.models;
  for (const result of report.results) for (const key of Object.keys(totals)) totals[key] += result[key];
  return { ...report, live: { provider, model: requestedModel, maxUsd, budgetReached, totals: { ...totals, costUsd: Number(usd(totals.costUsdMicros)) } } };
}

const usd = micros => (micros / 1_000_000).toFixed(6);

const pad = (text, width) => String(text).padEnd(width);

export function formatLiveTable(report) {
  const { live } = report;
  const lines = [formatTable(report), '', `Fournisseur : ${live.provider}, modèle : ${live.model ?? 'par défaut'}, plafond : ${live.maxUsd} $.`];
  lines.push(`${pad('Cas', 30)} ${pad('Modèle', 24)} ${pad('Entrée', 8)} ${pad('Sortie', 8)} Coût ($)`);
  for (const result of report.results) {
    lines.push(`${pad(result.id, 30)} ${pad(result.model ?? '—', 24)} ${pad(result.inputTokens, 8)} ${pad(result.outputTokens, 8)} ${usd(result.costUsdMicros)}${result.unknownCostCount ? ` (+${result.unknownCostCount} inconnu)` : ''}`);
  }
  const t = live.totals;
  lines.push(`Total : ${t.requests} requête(s), ${t.inputTokens} jetons en entrée, ${t.outputTokens} en sortie, ${usd(t.costUsdMicros)} $${t.unknownCostCount ? `, ${t.unknownCostCount} coût(s) inconnu(s)` : ''}.`);
  if (live.budgetReached) lines.push('Budget --max-usd atteint : les cas restants n’ont fait aucun appel.');
  return lines.join('\n');
}

const cell = text => String(text).replaceAll('|', '\\|').replace(/\s+/g, ' ');

export function toLiveMarkdown(report) {
  const { live } = report;
  const t = live.totals;
  const lines = [
    toMarkdown(report).trimEnd(), '',
    '## Fournisseur réel', '',
    `- Fournisseur : ${live.provider}`,
    `- Modèle demandé : ${live.model ?? 'par défaut'}`,
    `- Plafond : ${live.maxUsd} $${live.budgetReached ? ' (atteint : les cas restants n’ont fait aucun appel)' : ''}`,
    `- Total : ${t.requests} requête(s), ${t.inputTokens} jetons en entrée, ${t.outputTokens} en sortie, ${usd(t.costUsdMicros)} $${t.unknownCostCount ? `, ${t.unknownCostCount} coût(s) inconnu(s)` : ''}`, '',
    '| Cas | Modèle | Durée | Requêtes | Entrée | Sortie | Coût ($) |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.results.map(result => `| ${cell(result.id)} | ${cell(result.model ?? '—')} | ${result.durationMs} ms | ${result.requests} | ${result.inputTokens} | ${result.outputTokens} | ${usd(result.costUsdMicros)} |`),
  ];
  return `${lines.join('\n')}\n`;
}
