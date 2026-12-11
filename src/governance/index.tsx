import { useState, type ReactNode } from "react";
import { Check, RefreshCw, Undo2 } from "lucide-react";
import {
  AUDIT_ACTORS,
  AUDIT_DECISIONS,
  AUDIT_PAGE,
  RuleCreateSchema,
  classifyToolAction,
  type ActionClass,
  type ApprovalRule,
  type AuditActor,
  type AuditDecision,
} from "../../server/src/approval-policy";
import type {
  BudgetConfigView,
  IntegrationsConfigView,
} from "../../server/src/integrations-config-protocol";
import type { DiagnosticsSnapshot } from "../../server/src/protocol";
import { TOOL_SLUG } from "../../server/src/tools-protocol";
import {
  createToolRule,
  fetchDiagnostics,
  fetchToolAudit,
  fetchToolRules,
  revokeToolRule,
} from "../api";
import type { Port } from "../port";
import { Channels } from "./channels";
import { ConfigForm, field, useRemote } from "./config-kit";
import { Integrations } from "./integrations";
import { fetchIntegrationsConfig } from "./integrations-api";
import { Providers } from "./providers";
import { Skills } from "./skills";
import { WhatIfPanel } from "./what-if";
import { ENGINE_LABELS } from "./engines";
import "./style.css";

const DECISIONS: Record<AuditDecision, string> = {
  approved_rule: "Approuvée par règle",
  approved_manual: "Approuvée sur le PC",
  refused_manual: "Refusée sur le PC",
  blocked_policy: "Bloquée par la politique",
};
const ACTORS: Record<AuditActor, string> = {
  pc: "PC",
  policy: "Règle d’approbation",
  "mcp-policy": "Politique MCP",
  "builtin-policy": "Politique des lectures intégrées",
};
const CLASSES: Record<ActionClass, string> = {
  read: "lecture",
  write: "écriture",
  delete: "suppression",
  send: "envoi",
  pay: "paiement",
  credentials: "identifiants",
  unknown: "inconnue",
};
const SCOPES: Record<ApprovalRule["scope"], string> = {
  thread: "Ce fil",
  always: "Toujours (épinglé)",
  legacy: "Archivée v21",
};
/** The value of the scope select that means « every character ». A thread is `<bot>/<thread>`. */
const ALWAYS = "always";
const STATES = {
  ready: "Prêt",
  starting: "Démarrage",
  unavailable: "Indisponible",
} as const;

const when = (iso: string) =>
  new Date(iso).toLocaleString("fr-CA", {
    dateStyle: "medium",
    timeStyle: "short",
  });
const number = new Intl.NumberFormat("fr-CA");
const usd = new Intl.NumberFormat("fr-CA", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});
const dollars = (micros: number) => usd.format(micros / 1_000_000);
/** A sum of zero next to unpriced calls is not a cost: it reads « Coût inconnu », never 0,00 $. */
const knownCost = (micros: number, unknown: number) =>
  micros > 0 || unknown === 0 ? dollars(micros) : "Coût inconnu";
/** A local model is free to call: its requests cost zero, even those without a token count. */
const LOCAL_COST = "Local (0,00 $)";
const plural = (n: number, one: string, many: string) =>
  `${number.format(n)} ${n > 1 ? many : one}`;

/** `/api/diagnostics`, read again after each change of the store. */
export const useDiagnostics = (port: Port) =>
  useRemote(fetchDiagnostics, port.view.rev);

function UnknownCost({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="badge ez-gov-unknown">
      + {plural(count, "appel", "appels")} au coût inconnu
    </span>
  );
}

function Failure({ error }: { error: string }) {
  return error ? (
    <p className="notice" role="alert">
      {error}
    </p>
  ) : null;
}

const TABS = [
  { id: "rules", label: "Règles d’approbation" },
  { id: "audit", label: "Journal d’audit" },
  { id: "usage", label: "Budgets, coûts et outils" },
  { id: "providers", label: "Fournisseurs IA" },
  { id: "skills", label: "Compétences" },
  { id: "channels", label: "Canaux externes" },
  { id: "integrations", label: "Intégrations" },
] as const;
type Tab = (typeof TABS)[number]["id"];

export function GovernancePage({
  port,
  tab: initial = "rules",
}: {
  port: Port;
  tab?: Tab | undefined;
}) {
  const [tab, setTab] = useState<Tab>(initial);
  return (
    <div className="content-page ez-gov">
      <div className="eyebrow">GOUVERNANCE ET SUIVI</div>
      <h1>Ce que vos Bots peuvent faire, et ce que cela coûte.</h1>
      <div className="ez-gov-tabs" role="tablist" aria-label="Sections">
        {TABS.map((item) => (
          <button
            key={item.id}
            role="tab"
            id={`ez-gov-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`ez-gov-panel-${item.id}`}
            className={tab === item.id ? "outline selected" : "outline"}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <section
        role="tabpanel"
        id={`ez-gov-panel-${tab}`}
        aria-labelledby={`ez-gov-tab-${tab}`}
      >
        {tab === "rules" ? (
          <Rules port={port} />
        ) : tab === "audit" ? (
          <Audit port={port} />
        ) : tab === "skills" ? (
          <Skills />
        ) : tab === "channels" ? (
          <Channels bots={port.view.bots} />
        ) : tab === "providers" ? (
          <Providers port={port} />
        ) : tab === "integrations" ? (
          <Integrations port={port} />
        ) : (
          <Usage port={port} />
        )}
      </section>
    </div>
  );
}

/** A rule names one exact action: the account, version and schema of an active grant. */
type RulePin = {
  accountId: string;
  accountAlias: string;
  toolVersion: string;
  schemaSha256: string;
};

const pinLabel = (pin: {
  accountAlias: string;
  toolVersion: string;
  schemaSha256: string;
}) =>
  `${pin.accountAlias} · version ${pin.toolVersion} · schéma ${pin.schemaSha256.slice(0, 12)}…`;

function Rules({ port }: { port: Port }) {
  const rules = useRemote(fetchToolRules, port.view.rev);
  const [toolkit, setToolkit] = useState(""),
    [toolSlug, setToolSlug] = useState(""),
    [chosenScope, setChosenScope] = useState(ALWAYS),
    [chosenPin, setChosenPin] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [saved, setSaved] = useState("");
  const threads = port.view.bots.flatMap((bot) =>
    bot.threads
      .filter((thread) => thread.archivedAt === null)
      .map((thread) => ({
        value: `${bot.id}/${thread.id}`,
        botId: bot.id,
        threadId: thread.id,
        label: `Ce fil : ${bot.name} · ${thread.title}`,
      })),
  );
  // A character or thread removed while the form is open falls back to « Toujours », in the select and in the request alike.
  const thread = threads.find((t) => t.value === chosenScope) ?? null;
  const pins = [
    ...new Map(
      Object.values(port.view.tools.grants)
        .flat()
        .filter(
          (g) =>
            g.toolkit === toolkit &&
            g.toolSlug === toolSlug &&
            (!thread || g.botId === thread.botId),
        )
        .map((g): [string, RulePin] => [
          `${g.accountId}/${g.version}/${g.schemaSha256}`,
          {
            accountId: g.accountId,
            accountAlias: g.accountAlias,
            toolVersion: g.version,
            schemaSha256: g.schemaSha256,
          },
        ]),
    ).values(),
  ];
  const pin = pins[chosenPin] ?? pins[0] ?? null;
  const pinned = pin && {
    toolkit,
    toolSlug,
    accountId: pin.accountId,
    toolVersion: pin.toolVersion,
    schemaSha256: pin.schemaSha256,
  };
  const input =
    pinned &&
    (thread
      ? {
          scope: "thread" as const,
          ...pinned,
          botId: thread.botId,
          threadId: thread.threadId,
        }
      : { scope: "always" as const, ...pinned });
  const actionClass = TOOL_SLUG.test(toolSlug)
    ? classifyToolAction(toolSlug)
    : null;
  const problem =
    toolSlug && !actionClass
      ? "La lecture s’écrit en majuscules avec des _, par exemple GMAIL_FETCH_EMAILS."
      : actionClass && actionClass !== "read"
        ? `${toolSlug} est classée ${CLASSES[actionClass]} : une règle ne peut approuver qu’une lecture.`
        : toolkit && toolSlug && !pin
          ? `Aucun droit actif ne donne ${toolSlug}${thread ? " à ce Bot" : ""}. Donnez d’abord ce droit : la règle s’épingle sur son compte, sa version et son schéma.`
          : toolkit && input && !RuleCreateSchema.safeParse(input).success
            ? "Le service s’écrit en minuscules, par exemple gmail."
            : "";
  const ready =
    !problem && input !== null && RuleCreateSchema.safeParse(input).success;
  const botName = (id: string | null) =>
    id === null
      ? "Tous les Bots"
      : (port.view.bots.find((b) => b.id === id)?.name ?? "Bot supprimé");
  const scopeLabel = (rule: ApprovalRule) => {
    if (rule.scope === "always") return SCOPES.always;
    if (rule.scope === "legacy")
      return `${SCOPES.legacy} (${rule.legacyScope === "conversation" ? `${botName(rule.botId)} seulement` : "Tous les Bots"})`;
    const owner = port.view.bots.find((b) => b.id === rule.botId);
    const title =
      owner?.threads.find((t) => t.id === rule.threadId)?.title ?? "Fil retiré";
    return `${SCOPES.thread} : ${owner?.name ?? "Bot supprimé"} · ${title}`;
  };
  const aliasOf = (accountId: string) =>
    port.view.tools.accounts.find((a) => a.id === accountId)?.alias ??
    accountId;
  async function act(work: () => Promise<string>) {
    setBusy(true);
    setError("");
    setSaved("");
    try {
      setSaved(await work());
      rules.reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }
  const list = rules.data ?? [];
  return (
    <>
      <p className="ez-gov-lead">
        Une règle approuve d’avance une seule lecture d’un service, épinglée sur
        un compte, une version et un schéma. Une écriture, un envoi, une
        suppression ou un paiement attendent toujours votre approbation sur le
        PC, une fois par action.
      </p>
      <form
        className="ez-gov-form"
        aria-label="Nouvelle règle de lecture"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || !input) return;
          void act(async () => {
            const rule = await createToolRule(input);
            setToolSlug("");
            return `Règle enregistrée : ${rule.toolSlug} pour ${botName(rule.botId)}.`;
          });
        }}
      >
        <fieldset disabled={busy}>
          <label>
            Service
            <input
              required
              value={toolkit}
              placeholder="gmail"
              onChange={(e) => setToolkit(e.target.value.trim())}
            />
          </label>
          <label>
            Lecture autorisée
            <input
              required
              value={toolSlug}
              placeholder="GMAIL_FETCH_EMAILS"
              onChange={(e) => setToolSlug(e.target.value.trim().toUpperCase())}
            />
          </label>
          <label>
            Portée
            <select
              value={thread ? thread.value : ALWAYS}
              onChange={(e) => setChosenScope(e.target.value)}
            >
              <option value={ALWAYS}>{SCOPES.always}</option>
              {threads.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          {pins.length > 1 && (
            <label>
              Épinglage
              <select
                value={chosenPin < pins.length ? chosenPin : 0}
                onChange={(e) => setChosenPin(Number(e.target.value))}
              >
                {pins.map((p, i) => (
                  <option
                    key={`${p.accountId}/${p.toolVersion}/${p.schemaSha256}`}
                    value={i}
                  >
                    {pinLabel(p)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="black" disabled={!ready}>
            Créer la règle
            <Check size={16} />
          </button>
        </fieldset>
        {problem ? (
          <p className="ez-gov-hint">{problem}</p>
        ) : (
          pin && <p className="ez-gov-hint">Épinglée sur {pinLabel(pin)}</p>
        )}
      </form>
      <Failure error={error} />
      {saved && (
        <p className="notice" role="status">
          {saved}
        </p>
      )}
      <Failure error={rules.error} />
      {rules.data && !list.length ? (
        <p className="ez-gov-empty">Aucune règle pour le moment.</p>
      ) : (
        <div className="ez-gov-scroll">
          <table className="ez-gov-table" aria-label="Règles d’approbation">
            <thead>
              <tr>
                <th>Service</th>
                <th>Lecture</th>
                <th>Portée</th>
                <th>Épinglage</th>
                <th>Créée le</th>
                <th>État</th>
                <th>
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {[...list].reverse().map((rule) => (
                <tr key={rule.id}>
                  <td>{rule.toolkit}</td>
                  <td>
                    <code>{rule.toolSlug}</code>
                  </td>
                  <td>{scopeLabel(rule)}</td>
                  <td>
                    {rule.scope === "legacy"
                      ? "Aucun (règle v21)"
                      : pinLabel({
                          ...rule,
                          accountAlias: aliasOf(rule.accountId),
                        })}
                  </td>
                  <td>{when(rule.createdAt)}</td>
                  <td>
                    {rule.revokedAt ? (
                      <span className="badge failed">
                        Révoquée le {when(rule.revokedAt)}
                      </span>
                    ) : (
                      <span className="badge running">Active</span>
                    )}
                  </td>
                  <td>
                    {!rule.revokedAt && (
                      <button
                        className="outline"
                        disabled={busy}
                        aria-label={`Révoquer la règle ${rule.toolSlug} (${scopeLabel(rule)})`}
                        onClick={() =>
                          void act(async () => {
                            await revokeToolRule(rule.id);
                            return `Règle révoquée : ${rule.toolSlug}.`;
                          })
                        }
                      >
                        Révoquer
                        <Undo2 size={14} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <WhatIfPanel port={port} />
    </>
  );
}

function Audit({ port }: { port: Port }) {
  const audit = useRemote(
    (signal) => fetchToolAudit(AUDIT_PAGE.max, signal),
    port.view.rev,
  );
  const [decision, setDecision] = useState<AuditDecision | "">(""),
    [actor, setActor] = useState<AuditActor | "">(""),
    [search, setSearch] = useState("");
  const all = audit.data ?? [];
  const needle = search.trim().toLowerCase();
  const shown = all.filter(
    (entry) =>
      (!decision || entry.decision === decision) &&
      (!actor || entry.actor === actor) &&
      (!needle ||
        entry.toolkit.toLowerCase().includes(needle) ||
        entry.toolSlug.toLowerCase().includes(needle)),
  );
  return (
    <>
      <p className="ez-gov-lead">
        Chaque décision sur une action de service ajoute une ligne qui n’est
        jamais modifiée. La suppression d’un Bot efface aussi les lignes qui le
        concernent. Les {AUDIT_PAGE.max} plus récentes sont affichées.
      </p>
      <div className="ez-gov-filters">
        <label>
          Décision
          <select
            value={decision}
            onChange={(e) =>
              setDecision(
                AUDIT_DECISIONS.find((d) => d === e.target.value) ?? "",
              )
            }
          >
            <option value="">Toutes</option>
            {AUDIT_DECISIONS.map((d) => (
              <option key={d} value={d}>
                {DECISIONS[d]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Acteur
          <select
            value={actor}
            onChange={(e) =>
              setActor(AUDIT_ACTORS.find((a) => a === e.target.value) ?? "")
            }
          >
            <option value="">Tous</option>
            {AUDIT_ACTORS.map((a) => (
              <option key={a} value={a}>
                {ACTORS[a]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Service ou action
          <input
            type="search"
            value={search}
            placeholder="gmail"
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <button className="outline" onClick={audit.reload}>
          Actualiser
          <RefreshCw size={14} />
        </button>
      </div>
      <Failure error={audit.error} />
      <p className="ez-gov-count" role="status">
        {plural(shown.length, "entrée", "entrées")} sur{" "}
        {number.format(all.length)}
      </p>
      {audit.data && !shown.length ? (
        <p className="ez-gov-empty">
          {all.length
            ? "Aucune entrée ne correspond à ces filtres."
            : "Aucune décision n’a encore été enregistrée."}
        </p>
      ) : (
        <div className="ez-gov-scroll">
          <table className="ez-gov-table" aria-label="Journal d’audit">
            <thead>
              <tr>
                <th>Horodatage</th>
                <th>Service</th>
                <th>Action</th>
                <th>Classe</th>
                <th>Décision</th>
                <th>Acteur</th>
                <th>Raison</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((entry) => (
                <tr key={entry.id}>
                  <td>{when(entry.createdAt)}</td>
                  <td>{entry.toolkit}</td>
                  <td>
                    <code>{entry.toolSlug}</code>
                  </td>
                  <td>{CLASSES[entry.actionClass]}</td>
                  <td>
                    <span className={`badge ez-gov-decision ${entry.decision}`}>
                      {DECISIONS[entry.decision]}
                    </span>
                  </td>
                  <td>{ACTORS[entry.actor]}</td>
                  <td className="ez-gov-reason">{entry.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="ez-gov-card" aria-label={title}>
      <h3>{title}</h3>
      {children}
    </article>
  );
}

function Usage({ port }: { port: Port }) {
  const diagnostics = useDiagnostics(port);
  const integrations = useRemote(fetchIntegrationsConfig, port.view.rev);
  const data = diagnostics.data;
  const configs = integrations.data?.budgets ?? [];
  /** A save answers with the whole view; the counters are read again for the new ceiling. */
  function saved(view: IntegrationsConfigView) {
    integrations.set(view);
    diagnostics.reload();
  }
  return (
    <>
      <Failure error={diagnostics.error} />
      <Failure error={integrations.error} />
      {!data ? (
        <p className="ez-gov-empty">Lecture des compteurs…</p>
      ) : (
        <>
          <h2>Budgets du jour</h2>
          <div className="ez-gov-grid">
            {data.budgets.map((budget) => (
              <Budget
                key={budget.budget}
                budget={budget}
                config={configs.find((c) => c.budget === budget.budget)}
                onView={saved}
              />
            ))}
            {integrations.data?.honcho.configured &&
              !configs.some((c) => c.budget === "honcho") && (
                <Card title="Activer le budget Honcho">
                  <p className="ez-gov-hint">
                    Limitez le nombre d’appels de mémoire longue par jour.
                  </p>
                  <BudgetForm
                    budget="honcho"
                    config={undefined}
                    onView={saved}
                  />
                </Card>
              )}
          </div>
          <Spend usage={data.usageToday} />
          <h2>Moteurs et lectures</h2>
          <div className="ez-gov-grid">
            <Card title="Moteurs configurés">
              <ul className="ez-gov-list">
                {data.providers.map((provider) => (
                  <li key={provider.engine}>
                    <span>
                      <strong>{ENGINE_LABELS[provider.engine]}</strong>
                      {provider.isDefault && (
                        <span className="badge">Par défaut</span>
                      )}
                      {provider.models.length > 0 && (
                        <small>{provider.models.join(", ")}</small>
                      )}
                    </span>
                    <span
                      className={
                        provider.state === "ready" ? "badge running" : "badge"
                      }
                    >
                      {provider.configured && provider.state
                        ? STATES[provider.state]
                        : "Non configuré"}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
            <Card title="Lectures gouvernées">
              <ul className="ez-gov-list">
                {(
                  [
                    ["mcp", "Serveurs MCP"],
                    ["webSearch", "Recherche web"],
                    ["browser", "Navigateur isolé"],
                    ["composio", "Services connectés (Composio)"],
                  ] as const
                ).map(([key, label]) => (
                  <li key={key}>
                    <strong>{label}</strong>
                    <span
                      className={data.reads[key] ? "badge running" : "badge"}
                    >
                      {data.reads[key] ? "Disponible" : "Non configuré"}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="ez-gov-hint">
                {plural(data.activeWorkIds.length, "travail", "travaux")} en
                cours.
              </p>
            </Card>
          </div>
        </>
      )}
    </>
  );
}

const BUDGET_SOURCES: Record<BudgetConfigView["source"], string> = {
  default: "Par défaut",
  settings: "Réglages",
  env: "Environnement",
};

/** « 2.50 » or « 2,50 » dollars, as whole micro-dollars. Blank: no ceiling. */
function usdMicros(raw: string): number | null {
  if (!raw) return null;
  const value = Number(raw.replace(",", "."));
  if (!Number.isFinite(value) || value < 0)
    throw Error(
      "Le plafond en dollars doit être un nombre positif, par exemple 5.00.",
    );
  return Math.round(value * 1_000_000);
}

function BudgetForm({
  budget,
  config,
  onView,
}: {
  budget: string;
  config: BudgetConfigView | undefined;
  onView(view: IntegrationsConfigView): void;
}) {
  const ceiling = config?.spendPerDayUsdMicros;
  // Keyed on the saved values: a reset shows the default again, not the numbers typed before it.
  return (
    <ConfigForm
      label={`Modifier le budget ${budget}`}
      locked={
        config && !config.editable
          ? "MINO_BUDGETS fixe ce budget sur le serveur : il ne se change pas ici."
          : null
      }
      submit="Enregistrer"
      done={`Budget ${budget} enregistré.`}
      removal={
        config?.source === "settings"
          ? {
              input: { section: "budget", budget },
              label: "Réinitialiser",
              done: `Budget ${budget} remis par défaut.`,
              warning: null,
            }
          : null
      }
      build={(form) => ({
        section: "budget",
        budget,
        callsPerDay: Number(field(form, "callsPerDay")),
        spendPerDayUsdMicros: usdMicros(field(form, "usd")),
      })}
      onView={onView}
    >
      <label className="ez-gov-hint ez-gov-field">
        Appels par jour
        <input
          key={config?.callsPerDay}
          name="callsPerDay"
          type="number"
          required
          min={0}
          max={1000000}
          step={1}
          defaultValue={config?.callsPerDay ?? ""}
        />
      </label>
      <label className="ez-gov-hint ez-gov-field">
        Plafond USD / jour (facultatif)
        <input
          key={ceiling}
          name="usd"
          inputMode="decimal"
          autoComplete="off"
          pattern="[0-9]+([.,][0-9]{1,6})?"
          placeholder="5.00"
          defaultValue={ceiling == null ? "" : String(ceiling / 1_000_000)}
        />
      </label>
    </ConfigForm>
  );
}

function Budget({
  budget,
  config,
  onView,
}: {
  budget: DiagnosticsSnapshot["budgets"][number];
  config: BudgetConfigView | undefined;
  onView(view: IntegrationsConfigView): void;
}) {
  const share = budget.callsPerDay
    ? Math.min(100, (budget.calls / budget.callsPerDay) * 100)
    : 100;
  return (
    <Card title={`Budget ${budget.budget}`}>
      {config && (
        <p className="ez-gov-costs">
          <span className="badge">{BUDGET_SOURCES[config.source]}</span>
          {config.spendPerDayUsdMicros !== null && (
            <span>Plafond : {dollars(config.spendPerDayUsdMicros)} / jour</span>
          )}
        </p>
      )}
      <p className="ez-gov-figure">
        <strong>{number.format(budget.calls)}</strong> /{" "}
        {plural(budget.callsPerDay, "appel", "appels")}
      </p>
      <div
        className={share >= 90 ? "ez-gov-bar full" : "ez-gov-bar"}
        role="progressbar"
        aria-label={`Utilisation du budget ${budget.budget}`}
        aria-valuemin={0}
        aria-valuemax={budget.callsPerDay}
        aria-valuenow={budget.calls}
      >
        <span style={{ width: `${share}%` }} />
      </div>
      <p className="ez-gov-hint">
        {number.format(budget.remaining)} restant
        {budget.remaining > 1 ? "s" : ""} aujourd’hui
        {budget.capabilities.length > 0 &&
          ` · ${budget.capabilities.join(", ")}`}
      </p>
      <p className="ez-gov-costs">
        {budget.knownMicros > 0 && (
          <span>Coût connu {dollars(budget.knownMicros)}</span>
        )}
        {budget.estimatedMicros > 0 && (
          <span>Estimé {dollars(budget.estimatedMicros)}</span>
        )}
        <UnknownCost count={budget.unpricedCalls} />
      </p>
      {config && (
        <BudgetForm budget={budget.budget} config={config} onView={onView} />
      )}
    </Card>
  );
}

function Spend({ usage }: { usage: DiagnosticsSnapshot["usageToday"] }) {
  const known = usage.providers.reduce(
    (sum, p) => sum + p.knownCostUsdMicros,
    0,
  );
  const unknown = usage.providers.reduce(
    (sum, p) => sum + (p.provider === "local" ? 0 : p.unknownCostCount),
    0,
  );
  return (
    <>
      <h2>Usage et coûts du jour</h2>
      <p className="ez-gov-hint">
        Journée {usage.day} · tarifs du {usage.pricingVersion}. Un coût que le
        fournisseur ne permet pas de calculer reste inconnu : il n’est jamais
        compté comme zéro.
      </p>
      {!usage.providers.length ? (
        <p className="ez-gov-empty">Aucun appel facturé aujourd’hui.</p>
      ) : (
        <>
          <p className="ez-gov-total" aria-label="Total du jour">
            <span>
              {known > 0 || !unknown ? "Total connu : " : ""}
              <strong>{knownCost(known, unknown)}</strong>
            </span>
            <UnknownCost count={unknown} />
          </p>
          <div className="ez-gov-grid">
            {usage.providers.map((p) => (
              <Card
                key={p.provider}
                title={`Usage ${ENGINE_LABELS[p.provider]}`}
              >
                <dl className="ez-gov-dl">
                  <div>
                    <dt>Requêtes</dt>
                    <dd>{number.format(p.requests)}</dd>
                  </div>
                  <div>
                    <dt>Jetons en entrée</dt>
                    <dd>{number.format(p.inputTokens)}</dd>
                  </div>
                  <div>
                    <dt>Jetons en sortie</dt>
                    <dd>{number.format(p.outputTokens)}</dd>
                  </div>
                  <div>
                    <dt>Coût connu</dt>
                    <dd>
                      {p.provider === "local"
                        ? LOCAL_COST
                        : knownCost(p.knownCostUsdMicros, p.unknownCostCount)}
                    </dd>
                  </div>
                </dl>
                <p className="ez-gov-costs">
                  {p.provider !== "local" && (
                    <UnknownCost count={p.unknownCostCount} />
                  )}
                  {p.unknownUsageCount > 0 && (
                    <span className="badge">
                      {plural(p.unknownUsageCount, "requête", "requêtes")} sans
                      compteur de jetons
                    </span>
                  )}
                </p>
              </Card>
            ))}
          </div>
        </>
      )}
    </>
  );
}
