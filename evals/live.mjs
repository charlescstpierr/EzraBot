import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DEFAULT_POLICY, withApiCapabilities } from '../server/dist/src/admission.js';
import { apiModels, createApiEngine } from '../server/dist/src/api-engine.js';
import { API_PROVIDER_ENV, ApiProviderConfigError, takeApiProviderConfig } from '../server/dist/src/child-env.js';
import { MODEL_ID } from '../server/dist/src/protocol.js';
import { openStore } from '../server/dist/src/store.js';
import { createActionDesk } from '../server/dist/src/tool-desk.js';
import { costUsdMicros } from '../server/dist/src/usage-ledger.js';
import { createWorker } from '../server/dist/src/worker.js';
import LIVE_CASES from './cases/live.mjs';
import { formatTable, runEvals, toMarkdown } from './lib/harness.mjs';
import { MASCOTS, ok, rid, rows } from './lib/server.mjs';

export { LIVE_CASES, MODEL_ID };
export const LIVE_PROVIDERS = ['openai', 'anthropic', 'gemini', 'local'];
export const DEFAULT_MAX_USD = 0.25;
export const LIVE_CASE_TIMEOUT_MS = 180_000;
const TURN_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 2_000;
const BASE_INPUT_TOKENS_BOUND = 2_000;

export const requiredVariable = provider => (provider === 'local' ? 'MINO_LOCAL_BASE_URL' : API_PROVIDER_ENV[provider].key);

export function takeLiveProviderConfig(env, provider) {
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

function redactSecret(value, secret) {
  if (!secret || typeof value !== 'string') return value;
  return value.replaceAll(secret, '[CLÉ MASQUÉE]');
}

function redactTree(value, secret) {
  if (!secret) return value;
  if (typeof value === 'string') return redactSecret(value, secret);
  if (Array.isArray(value)) return value.map(item => redactTree(item, secret));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactTree(item, secret)]));
  }
  return value;
}

function estimateRequestBoundMicros(provider, model, inputChars) {
  if (provider === 'local') return 0;
  if (!model) return null;
  const inputTokensBound = BASE_INPUT_TOKENS_BOUND + Math.ceil(inputChars / 2);
  return costUsdMicros(provider, model, inputTokensBound, MAX_OUTPUT_TOKENS);
}

function openRig(context, live, metrics, budget, options = {}) {
  const dir = context.tempDir('live');
  const path = join(dir, 'mino.sqlite');
  const { provider } = live;
  const closers = [];
  const registerClose = (fn) => {
    let done = false;
    const once = async () => {
      if (done) return;
      done = true;
      await fn();
    };
    closers.push(once);
    context.defer(once);
  };

  let desk = null;
  const store = openStore({
    path, mascots: MASCOTS,
    policy: withApiCapabilities(DEFAULT_POLICY, [provider]),
    engines: { default: provider, configured: [provider], tools: [provider] },
    readTools: () => desk?.readTools() ?? [],
  });
  registerClose(() => { store.close(); });

  const rawEngine = createApiEngine({ provider, ...live.config, turnTimeoutMs: TURN_TIMEOUT_MS, maxOutputTokens: MAX_OUTPUT_TOKENS });
  registerClose(() => rawEngine.close());

  let lastLedgerCost = 0;
  let lastLedgerUnknown = 0;
  const syncBudgetFromStore = () => {
    const today = store.usageLedger.today().providers.find(entry => entry.provider === provider);
    if (!today) return;
    const deltaCost = today.knownCostUsdMicros - lastLedgerCost;
    const deltaUnknown = today.unknownCostCount - lastLedgerUnknown;
    if (deltaCost > 0) {
      budget.spentMicros += deltaCost;
      lastLedgerCost = today.knownCostUsdMicros;
    }
    if (deltaUnknown > 0) {
      budget.unknownCostCount += deltaUnknown;
      lastLedgerUnknown = today.unknownCostCount;
    }
  };

  const checkBeforeRequest = (inputChars) => {
    syncBudgetFromStore();
    if (provider === 'local') return { ok: true };
    if (budget.unknownCostCount > 0) {
      budget.reached = true;
      return { ok: false, reason: 'Coût inconnu enregistré : impossible de garantir le plafond --max-usd. Aucun appel n’est parti.' };
    }
    const bound = estimateRequestBoundMicros(provider, budget.effectiveModel, inputChars);
    if (bound === null) {
      budget.reached = true;
      return { ok: false, reason: `Tarif inconnu pour « ${budget.effectiveModel ?? 'par défaut'} » : impossible de garantir --max-usd. Aucun appel n’est parti.` };
    }
    if (budget.spentMicros + bound > budget.maxMicros) {
      budget.reached = true;
      return {
        ok: false,
        reason: `Budget atteint : ${usd(budget.spentMicros)} $ dépensés, borne de la requête suivante ${usd(bound)} $ dépasse --max-usd ${budget.maxUsd}. Aucun appel n’est parti.`,
      };
    }
    return { ok: true };
  };

  const engine = {
    status: () => rawEngine.status(),
    catalog: () => rawEngine.catalog(),
    onUsage: listener => rawEngine.onUsage(listener),
    close: () => rawEngine.close(),
    run(input) {
      let round = 0;
      const baseInputChars = input.turn.baseInstructions.length + input.turn.input.length;
      const checkRound = () => {
        const estimatedChars = baseInputChars + round * 8_000;
        round += 1;
        return checkBeforeRequest(estimatedChars);
      };
      const guardedDepart = () => {
        const verdict = checkRound();
        if (!verdict.ok) return verdict;
        return input.depart();
      };
      const guardedContinueTurn = input.continueTurn
        ? () => {
          const verdict = checkRound();
          if (!verdict.ok) return verdict;
          return input.continueTurn();
        }
        : undefined;
      return rawEngine.run({
        ...input,
        depart: guardedDepart,
        ...(guardedContinueTurn ? { continueTurn: guardedContinueTurn } : {}),
      });
    },
  };

  let worker = null;
  desk = createActionDesk({ store, provider: null, port: 0, wake: () => worker?.kick(), mcp: options.mcp ?? null, closeGraceMs: 50 });
  registerClose(() => desk.close());

  worker = createWorker({ store, engines: { chat: engine, doc: engine }, tools: desk });
  registerClose(() => worker.close());

  let metricsCounted = false;
  let closing = null;
  const shutdown = () => (closing ??= (async () => {
    const errors = [];
    for (const closeStep of [...closers].reverse()) {
      try {
        await closeStep();
      } catch (error) {
        errors.push(error);
      }
    }
    if (!metricsCounted) {
      metricsCounted = true;
      try {
        let caseCost = 0;
        let caseUnknown = 0;
        for (const row of rows(path, 'SELECT model, input_tokens, output_tokens, cost_usd_micros FROM usage_ledger ORDER BY seq')) {
          metrics.requests += 1;
          if (row.input_tokens === null || row.output_tokens === null) metrics.unknownUsageCount += 1;
          metrics.inputTokens += row.input_tokens ?? 0;
          metrics.outputTokens += row.output_tokens ?? 0;
          if (row.cost_usd_micros === null) {
            metrics.unknownCostCount += 1;
            caseUnknown += 1;
          } else {
            metrics.costUsdMicros += row.cost_usd_micros;
            caseCost += row.cost_usd_micros;
          }
          if (!metrics.models.includes(row.model)) metrics.models.push(row.model);
        }
        if (caseCost > lastLedgerCost) budget.spentMicros += caseCost - lastLedgerCost;
        if (caseUnknown > lastLedgerUnknown) budget.unknownCostCount += caseUnknown - lastLedgerUnknown;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  })());
  context.defer(shutdown);
  ok(store.dispatch({ type: 'bot.configure', requestId: rid(), botId: 'nova', model: live.model, effort: null, speed: 'standard', engine: provider }));

  return {
    path, store,
    instruct(instructions) {
      ok(store.dispatch({ type: 'bot.update', requestId: rid(), botId: 'nova', instructions }));
    },
    async ask(text) {
      const sent = ok(store.dispatch({ type: 'message.send', requestId: rid(), botId: 'nova', text, attachments: [] }));
      worker.kick();
      await worker.idle();
      syncBudgetFromStore();
      const view = store.view();
      const attempt = view.works.find(work => work.id === sent.workId)?.attempt;
      assert.equal(attempt?.state, 'succeeded', `Le tour n’a pas réussi (${attempt?.state ?? 'absent'}) : ${redactSecret(attempt?.error ?? 'aucune erreur enregistrée', live.config.apiKey)}`);
      const reply = view.messages.filter(message => message.role === 'assistant' && message.workId === sent.workId).at(-1);
      assert(reply, 'Aucune réponse enregistrée pour ce tour.');
      return { workId: sent.workId, text: reply.text, used: attempt.used };
    },
    close: shutdown,
  };
}

export async function runLiveEvals({ provider, config, model = null, maxUsd = DEFAULT_MAX_USD, cases = LIVE_CASES, timeoutMs = LIVE_CASE_TIMEOUT_MS }) {
  const requestedModel = model ?? (provider === 'local' ? config.model ?? null : apiModels(provider).find(entry => entry.isDefault)?.id ?? null);
  const maxMicros = Math.round(maxUsd * 1_000_000);
  const live = { provider, config, model };
  const metricsById = new Map();
  const budget = { maxUsd, maxMicros, spentMicros: 0, unknownCostCount: 0, reached: false, effectiveModel: requestedModel };

  const wrapped = cases.map(evalCase => ({
    ...evalCase,
    run(context) {
      if (provider !== 'local') {
        if (budget.unknownCostCount > 0) {
          budget.reached = true;
          throw new Error('Coût inconnu enregistré : impossible de garantir le plafond --max-usd. Ce cas n’a fait aucun appel.');
        }
        const bound = estimateRequestBoundMicros(provider, budget.effectiveModel, 0);
        if (bound === null) {
          budget.reached = true;
          throw new Error(`Tarif inconnu pour « ${budget.effectiveModel ?? 'par défaut'} » : impossible de garantir --max-usd. Ce cas n’a fait aucun appel.`);
        }
        if (budget.spentMicros + bound > maxMicros) {
          budget.reached = true;
          throw new Error(`Budget atteint : ${usd(budget.spentMicros)} $ dépensés, borne minimale (${usd(bound)} $) dépasse --max-usd ${maxUsd}. Ce cas n’a fait aucun appel.`);
        }
      }
      const metrics = blankMetrics();
      metricsById.set(evalCase.id, metrics);
      return evalCase.run(context, { open: (options = {}) => openRig(context, live, metrics, budget, options) });
    },
  }));

  const report = await runEvals(wrapped, {
    timeoutMs,
    onResult(result) {
      const metrics = metricsById.get(result.id) ?? blankMetrics();
      const { models, ...counts } = metrics;
      Object.assign(result, { provider, model: models.join(', ') || requestedModel, ...counts });
    },
  });
  const totals = blankMetrics();
  delete totals.models;
  for (const result of report.results) for (const key of Object.keys(totals)) totals[key] += result[key];
  return redactTree(
    { ...report, live: { provider, model: requestedModel, maxUsd, budgetReached: budget.reached, totals: { ...totals, costUsd: Number(usd(totals.costUsdMicros)) } } },
    config.apiKey,
  );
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
  if (live.budgetReached) lines.push('Budget --max-usd atteint : les appels suivants n’ont pas été lancés.');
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
    `- Plafond : ${live.maxUsd} $${live.budgetReached ? ' (atteint : les appels suivants n’ont pas été lancés)' : ''}`,
    `- Total : ${t.requests} requête(s), ${t.inputTokens} jetons en entrée, ${t.outputTokens} en sortie, ${usd(t.costUsdMicros)} $${t.unknownCostCount ? `, ${t.unknownCostCount} coût(s) inconnu(s)` : ''}`, '',
    '| Cas | Modèle | Durée | Requêtes | Entrée | Sortie | Coût ($) |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.results.map(result => `| ${cell(result.id)} | ${cell(result.model ?? '—')} | ${result.durationMs} ms | ${result.requests} | ${result.inputTokens} | ${result.outputTokens} | ${usd(result.costUsdMicros)} |`),
  ];
  return `${lines.join('\n')}\n`;
}
