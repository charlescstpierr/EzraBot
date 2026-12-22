import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import type { BotView } from "../../server/src/protocol";
import {
  TOOL_LIMITS,
  type AvailableTool,
  type PriorReplies,
  type ServiceOption,
} from "../../server/src/tools-protocol";
import { toolsRequest, uid } from "../api";
import { KeySaved, KeySetup } from "./key-setup";
import { failureText, freeAlias, useLinkFlow } from "./link-flow";
import type { Port } from "../port";
import { useToolCommand } from "./command";
import {
  PendingDecisions,
  WithdrawalQuestion,
  withdrawnBy,
} from "./withdrawal";

const MISSING_KEY =
  "Aucune clé Composio n’est configurée sur ce serveur. Les services connectés sont désactivés : rien ne peut être relié ni exécuté.";

/** Beyond this many services the catalogue gets a search field and popular shortcuts. */
const LARGE_CATALOG = 5;
const POPULAR = 6;
const folded = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

type QuickPreset = "read" | "propose";
/**
 * The actions a one-click choice grants: the reads, or the reads then the writes.
 * The class is the approval policy's reading of the action; each action still waits for its own confirmation.
 */
function quickChoice(
  tools: readonly AvailableTool[],
  preset: QuickPreset,
  limit: number = TOOL_LIMITS.grantsPerBot,
) {
  if (limit <= 0) return [];
  const grantable = tools.filter((tool) => tool.grantable);
  const reads = grantable.filter((tool) => tool.actionClass === "read");
  const chosen =
    preset === "read"
      ? reads
      : [...reads, ...grantable.filter((tool) => tool.actionClass === "write")];
  return chosen.slice(0, limit).map((tool) => tool.slug);
}
const toolCount = (count: number) =>
  `${count} ${count > 1 ? "outils" : "outil"}`;

type CatalogState =
  | { kind: "loading" }
  | { kind: "ready"; services: ServiceOption[] }
  | { kind: "error"; message: string };

export function ToolConnections({ port }: { port: Port }) {
  const tools = port.view.tools;
  const [catalog, setCatalog] = useState<CatalogState>({ kind: "loading" });
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [serviceId, setServiceId] = useState("");
  const [alias, setAlias] = useState("");
  const [query, setQuery] = useState("");
  const [keyNotice, setKeyNotice] = useState("");
  const configured = tools.status.state !== "missing_key";
  const flow = useLinkFlow(configured);
  const state = flow.state;

  useEffect(() => {
    if (!configured) return;
    const controller = new AbortController();
    setCatalog({ kind: "loading" });
    void toolsRequest("catalog", "catalog", undefined, controller.signal)
      .then((reply) => {
        if (controller.signal.aborted) return;
        setCatalog({ kind: "ready", services: reply.services });
        setServiceId(
          reply.services.find((service) => service.connectable)?.id ?? "",
        );
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setCatalog({ kind: "error", message: failureText(reason) });
      });
    return () => controller.abort();
  }, [configured, catalogAttempt]);

  const keyChanged = (message: string) => {
    flow.stop();
    setKeyNotice(message);
    setCatalogAttempt((attempt) => attempt + 1);
    port.refresh?.();
  };
  const keyStatus = keyNotice && (
    <p className="ez-key-notice" role="status">
      {keyNotice}
    </p>
  );
  if (!configured)
    return (
      <section className="ez-tools" aria-label="Services connectés">
        <h3>Services connectés</h3>
        <p className="notice" role="status">
          {MISSING_KEY}
        </p>
        {tools.status.state === "missing_key" && tools.status.configurable && (
          <KeySetup
            persistent={tools.status.persistent === true}
            onSaved={() =>
              keyChanged(
                "Clé Composio activée. Choisissez un service à relier.",
              )
            }
          />
        )}
        {keyStatus}
        <PendingDecisions port={port} />
      </section>
    );
  const services = catalog.kind === "ready" ? catalog.services : [];
  const large = services.length > LARGE_CATALOG;
  const matching = (text: string) =>
    services.filter((service) =>
      folded(`${service.name} ${service.toolkit}`).includes(
        folded(text.trim()),
      ),
    );
  const shown = large && query.trim() ? matching(query) : services;
  const popular = large
    ? services.filter((service) => service.connectable).slice(0, POPULAR)
    : [];
  // Derive both the displayed select option and the submitted id from the same filtered list.
  const effectiveServiceId = shown.some(
    (service) => service.id === serviceId && service.connectable,
  )
    ? serviceId
    : (shown.find((service) => service.connectable)?.id ?? "");
  const chosen = shown.find((service) => service.id === effectiveServiceId);
  const busy = flow.busy;
  const defaultAlias = (service: ServiceOption) =>
    freeAlias(service.name, tools.accounts);
  async function connect() {
    if (!chosen?.connectable) return;
    const started = await flow.open((signal) =>
      toolsRequest(
        "link",
        "link",
        {
          serviceId: chosen.id,
          alias: alias.trim() || defaultAlias(chosen),
        },
        signal,
      ),
    );
    if (started) setAlias("");
  }
  return (
    <section className="ez-tools" aria-label="Services connectés">
      <h3>Services connectés</h3>
      <p>
        Connectez un compte, puis choisissez ses droits dans la page du Bot.
        Chaque action demandera votre confirmation.
      </p>
      {tools.status.state === "ready" &&
        (tools.status.source === "vault" ||
          tools.status.source === "session") && (
          <KeySaved source={tools.status.source} onChanged={keyChanged} />
        )}
      {tools.status.state === "ready" && tools.status.source === "env" && (
        <small>Clé configurée par l’environnement du serveur.</small>
      )}
      {keyStatus}
      <PendingDecisions port={port} />
      {!tools.accounts.length && !tools.links.length && (
        <p>Aucun compte relié pour le moment.</p>
      )}
      <ul className="ez-tools-list">
        {tools.accounts
          .filter(
            (account) =>
              !tools.links.some((link) => link.accountId === account.id),
          )
          .map((account) => (
            <li key={account.id}>
              <strong>{account.alias}</strong>
              <span>
                {account.status === "ACTIVE" ? "Connecté" : "Compte inactif"}
              </span>
            </li>
          ))}
        {tools.links.map((link) => (
          <li key={link.id}>
            <strong>
              {tools.accounts.find((account) => account.id === link.accountId)
                ?.alias ??
                services.find((service) => service.toolkit === link.toolkit)
                  ?.name ??
                "Compte à connecter"}
            </strong>
            <span>
              {link.state === "failed"
                ? "Connexion non aboutie"
                : "Connexion en attente"}
            </span>
            <button
              type="button"
              className="outline"
              disabled={busy}
              onClick={() => flow.check(link.id)}
            >
              Vérifier la connexion
            </button>
          </li>
        ))}
      </ul>
      {catalog.kind === "loading" && (
        <p role="status">Chargement des services…</p>
      )}
      {catalog.kind === "error" && (
        <div role="alert">
          <p>{catalog.message}</p>
          <button
            className="outline"
            onClick={() => setCatalogAttempt((attempt) => attempt + 1)}
          >
            Recharger les services
          </button>
        </div>
      )}
      {catalog.kind === "ready" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void connect();
          }}
        >
          {large && (
            <>
              <label>
                Rechercher un service
                <input
                  type="search"
                  disabled={busy}
                  value={query}
                  placeholder="Gmail, Notion, Slack…"
                  onChange={(event) => {
                    const next = event.target.value;
                    setQuery(next);
                    const found = next.trim() ? matching(next) : services;
                    if (!found.some((service) => service.id === serviceId))
                      setServiceId(
                        found.find((service) => service.connectable)?.id ?? "",
                      );
                  }}
                />
              </label>
              <div
                className="ez-service-chips"
                role="group"
                aria-label="Services populaires"
              >
                {popular.map((service) => (
                  <button
                    key={service.id}
                    type="button"
                    className="outline"
                    disabled={busy}
                    aria-pressed={service.id === effectiveServiceId}
                    onClick={() => {
                      setQuery("");
                      setServiceId(service.id);
                    }}
                  >
                    {service.name}
                  </button>
                ))}
              </div>
            </>
          )}
          <label>
            Service à relier
            <select
              disabled={busy}
              value={effectiveServiceId}
              onChange={(event) => setServiceId(event.target.value)}
            >
              {shown.map((service) => (
                <option
                  key={service.id}
                  value={service.id}
                  disabled={!service.connectable}
                >
                  {service.name}
                  {service.connectable ? "" : " (indisponible)"}
                </option>
              ))}
            </select>
          </label>
          {!shown.length && services.length > 0 && (
            <small role="status">
              Aucun service ne correspond à « {query.trim()} ».
            </small>
          )}
          <button className="black" disabled={busy || !chosen?.connectable}>
            {state.kind === "opening" ? "Ouverture…" : "Connecter"}
          </button>
          {services.some((service) => !service.connectable) && (
            <details>
              <summary>Services indisponibles</summary>
              {services
                .filter((service) => !service.connectable)
                .map((service) => (
                  <small key={service.id}>
                    {service.name} · {service.reason}
                  </small>
                ))}
            </details>
          )}
          {!services.length && (
            <p>Ce serveur ne propose aucun service à connecter.</p>
          )}
          <details className="ez-connection-details">
            <summary>Nom du compte (facultatif)</summary>
            <label>
              Nom de ce compte
              <input
                disabled={busy}
                maxLength={40}
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
                placeholder={chosen ? defaultAlias(chosen) : "Nom du compte"}
              />
            </label>
            <small>
              Utilisez un nom distinct pour reconnaître le compte sur les
              demandes de confirmation.
            </small>
          </details>
        </form>
      )}
      {state.kind === "waiting" && (
        <div className="notice" role="status">
          <p>
            Terminez la connexion chez le fournisseur. La vérification se fait
            automatiquement à votre retour.
          </p>
          <button
            type="button"
            className="outline"
            onClick={() => flow.checkNow()}
          >
            Vérifier maintenant
          </button>
          <button type="button" className="outline" onClick={() => flow.stop()}>
            Arrêter la vérification
          </button>
        </div>
      )}
      {(state.kind === "waiting" || state.kind === "error") &&
        state.fallback && (
          <a
            className="black ez-connection-fallback"
            href={state.fallback}
            target="_blank"
            rel="noopener noreferrer"
          >
            Ouvrir la page de connexion
          </a>
        )}
      {state.kind === "success" && (
        <p role="status">
          Compte connecté. Vous pouvez maintenant choisir ses droits dans la
          page du Bot.
        </p>
      )}
      <QuickGrant port={port} fresh={state.kind === "success"} />
      {state.kind === "error" && (
        <div className="notice" role="alert">
          <p>{state.message}</p>
          {state.linkId && (
            <button
              className="outline"
              onClick={() => {
                if (state.linkId) flow.check(state.linkId, state.fallback);
              }}
            >
              Réessayer la vérification
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** One click gives a character the reads of an account, or its reads and writes. Each action still waits for a confirmation. */
function QuickGrant({ port, fresh }: { port: Port; fresh: boolean }) {
  const tools = port.view.tools;
  const bots = port.view.bots;
  const accounts = tools.accounts
    .filter((account) => account.status === "ACTIVE")
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt));
  const granted = new Set(
    Object.values(tools.grants)
      .flat()
      .map((grant) => grant.accountId),
  );
  const [accountId, setAccountId] = useState(""),
    [botId, setBotId] = useState(""),
    [loading, setLoading] = useState(false),
    [done, setDone] = useState(""),
    [error, setError] = useState(""),
    [asked, setAsked] = useState<{
      botId: string;
      accountId: string;
      preset: QuickPreset;
      chosen: AvailableTool[];
    } | null>(null);
  const action = useToolCommand(port);
  // The newest account without any right first: after a connection, it is the one just connected.
  const account =
    accounts.find((candidate) => candidate.id === accountId) ??
    accounts.find((candidate) => !granted.has(candidate.id)) ??
    accounts[0];
  const bot =
    bots.find((candidate) => candidate.id === botId) ??
    bots.find((candidate) => candidate.id === port.view.activeBotId) ??
    bots[0];
  if (!account || !bot) return null;
  const remaining = Math.max(
    0,
    TOOL_LIMITS.grantsPerBot -
      (tools.grants[bot.id] ?? []).filter(
        (grant) => grant.toolkit !== account.toolkit,
      ).length,
  );
  const locked = loading || action.locked;
  const question =
    asked && asked.botId === bot.id && asked.accountId === account.id
      ? asked
      : null;
  const withdrawn = question
    ? withdrawnBy(tools.grants[bot.id] ?? [], account, question.chosen)
    : [];
  async function grant(preset: QuickPreset) {
    if (!account || !bot || locked) return;
    const target = { account, bot, limit: remaining };
    setAsked(null);
    if (target.limit <= 0) {
      setError(
        `${target.bot.name} atteint déjà la limite de ${TOOL_LIMITS.grantsPerBot} outils sur d’autres services. Retirez-en un avant d’en ajouter.`,
      );
      return;
    }
    setLoading(true);
    setDone("");
    setError("");
    let available: AvailableTool[];
    try {
      available = (
        await toolsRequest(
          "available",
          `available?accountId=${encodeURIComponent(target.account.id)}`,
        )
      ).tools;
    } catch (reason) {
      setError(failureText(reason));
      return;
    } finally {
      setLoading(false);
    }
    const toolSlugs = quickChoice(available, preset, target.limit);
    if (!toolSlugs.length) {
      setError(
        preset === "read"
          ? `${target.account.alias} ne propose aucune lecture à accorder. Rien n’a changé.`
          : `${target.account.alias} ne propose aucun outil à accorder. Rien n’a changé.`,
      );
      return;
    }
    const chosen = available.filter((tool) => toolSlugs.includes(tool.slug));
    if (
      withdrawnBy(tools.grants[target.bot.id] ?? [], target.account, chosen)
        .length
    )
      setAsked({
        botId: target.bot.id,
        accountId: target.account.id,
        preset,
        chosen,
      });
    else await save(target, preset, toolSlugs);
  }
  async function save(
    target: { account: { id: string }; bot: BotView },
    preset: QuickPreset,
    toolSlugs: string[],
    priorReplies?: PriorReplies,
  ) {
    await action.send(
      {
        type: "tools.grant",
        requestId: uid(),
        botId: target.bot.id,
        accountId: target.account.id,
        toolSlugs,
        grantScope: preset === "read" ? "read_only" : "known",
        ...(priorReplies ? { priorReplies } : {}),
      },
      (accepted) => {
        setAsked(null);
        const count =
          accepted.result.kind === "grants"
            ? accepted.result.grantIds.length
            : toolSlugs.length;
        const given = count > 1 ? "accordés" : "accordé";
        setAccountId(target.account.id);
        setBotId(target.bot.id);
        setDone(
          preset === "read"
            ? `${toolCount(count)} en lecture seule ${given} à ${target.bot.name}.`
            : `${toolCount(count)} ${given} à ${target.bot.name}. Chaque écriture demandera votre confirmation.`,
        );
      },
    );
  }
  return (
    <section
      className="ez-quick-grant"
      data-fresh={fresh || undefined}
      aria-label="Donner accès rapidement"
    >
      <h4>Donner accès rapidement</h4>
      <div className="ez-quick-grant-fields">
        <label>
          Compte à autoriser
          <select
            disabled={locked}
            value={account.id}
            onChange={(event) => {
              setAccountId(event.target.value);
              setAsked(null);
              setDone("");
            }}
          >
            {accounts.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.alias} · {candidate.toolkit}
              </option>
            ))}
          </select>
        </label>
        <label>
          Bot
          <select
            disabled={locked}
            value={bot.id}
            onChange={(event) => {
              setBotId(event.target.value);
              setAsked(null);
              setDone("");
            }}
          >
            {bots.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="actions">
        <button
          type="button"
          className="black"
          disabled={locked}
          onClick={() => void grant("read")}
        >
          Autoriser la lecture seule
        </button>
        <button
          type="button"
          className="outline"
          disabled={locked}
          onClick={() => void grant("propose")}
        >
          Lecture + propositions d’actions
        </button>
      </div>
      <small>
        Les droits de {bot.name} sur {account.toolkit} deviennent ce choix, au
        plus {TOOL_LIMITS.grantsPerBot} outils. Chaque action attend votre
        confirmation sur ce PC.
      </small>
      {question && withdrawn.length > 0 && (
        <WithdrawalQuestion
          botName={bot.name}
          grants={withdrawn}
          locked={locked}
          onCancel={() => setAsked(null)}
          onConfirm={(priorReplies) =>
            void save(
              { account, bot },
              question.preset,
              question.chosen.map((tool) => tool.slug),
              priorReplies,
            )
          }
        />
      )}
      {loading && <p role="status">Lecture des outils du compte…</p>}
      {done && <p role="status">{done}</p>}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {action.feedback}
    </section>
  );
}

export function ToolGrants({ port, bot }: { port: Port; bot: BotView }) {
  const tools = port.view.tools;
  const grants = tools.grants[bot.id] ?? [];
  const accounts = tools.accounts.filter(
    (account) => account.status === "ACTIVE",
  );
  const [accountId, setAccountId] = useState(""),
    [available, setAvailable] = useState<{
      accountId: string;
      tools: AvailableTool[];
    } | null>(null),
    [selected, setSelected] = useState<string[]>([]),
    [presetScope, setPresetScope] = useState<"read_only" | "known" | null>(
      null,
    ),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [leaving, setLeaving] = useState<string | null>(null),
    [asking, setAsking] = useState(false);
  const action = useToolCommand(port);
  const account = accounts.find((candidate) => candidate.id === accountId);
  const withdrawn =
    account && available?.accountId === account.id
      ? withdrawnBy(
          grants,
          account,
          available.tools.filter((tool) => selected.includes(tool.slug)),
        )
      : [];
  const changeSelection = (
    slugs: (current: string[]) => string[],
    scope: "read_only" | "known" | null,
  ) => {
    setSelected(slugs);
    setPresetScope(scope);
    setAsking(false);
  };
  const save = (priorReplies?: PriorReplies) => {
    if (!account || !selected.length) return;
    void action.send(
      {
        type: "tools.grant",
        requestId: uid(),
        botId: bot.id,
        accountId: account.id,
        toolSlugs: selected,
        ...(presetScope ? { grantScope: presetScope } : {}),
        ...(priorReplies ? { priorReplies } : {}),
      },
      () => {
        setAvailable(null);
        setPresetScope(null);
        setAsking(false);
      },
    );
  };
  if (tools.status.state === "missing_key")
    return (
      <section className="ez-tools" aria-label="Services connectés">
        <h3>Services connectés</h3>
        <p className="notice" role="status">
          {MISSING_KEY}
        </p>
        {tools.status.configurable && (
          <p>Ajoutez une clé Composio dans les préférences pour les activer.</p>
        )}
        <PendingDecisions port={port} botId={bot.id} />
      </section>
    );
  return (
    <section className="ez-tools" aria-label="Services connectés">
      <h3>Services connectés</h3>
      <p>
        {bot.name} peut seulement proposer les actions listées ici. Chaque
        action attend votre confirmation sur ce PC, lecture comprise.
      </p>
      <PendingDecisions port={port} botId={bot.id} />
      {!grants.length && <p>{bot.name} n’a aucun droit pour le moment.</p>}
      <ul className="ez-tools-list">
        {grants.map((grant) => (
          <li key={grant.id}>
            <strong>{grant.toolSlug}</strong>
            <span>
              {grant.toolkit} · {grant.accountAlias}
            </span>
            <span>version {grant.version}</span>
            <button
              type="button"
              className="outline"
              disabled={action.locked}
              aria-label={`Retirer ${grant.toolSlug}`}
              aria-expanded={leaving === grant.id}
              onClick={() => setLeaving(grant.id)}
            >
              Retirer
              <X size={14} />
            </button>
            {leaving === grant.id && (
              <WithdrawalQuestion
                botName={bot.name}
                grants={[grant]}
                locked={action.locked}
                onCancel={() => setLeaving(null)}
                onConfirm={(priorReplies) =>
                  void action.send({
                    type: "tools.revoke",
                    requestId: uid(),
                    botId: bot.id,
                    grantId: grant.id,
                    priorReplies,
                  })
                }
              />
            )}
          </li>
        ))}
      </ul>
      {!accounts.length ? (
        <p className="notice">Reliez d’abord un compte dans les préférences.</p>
      ) : (
        <>
          <label>
            Compte à utiliser
            <select
              value={accountId}
              onChange={(event) => {
                setAccountId(event.target.value);
                setAvailable(null);
                setPresetScope(null);
                setAsking(false);
              }}
            >
              <option value="">Choisir un compte</option>
              {accounts.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.alias} · {candidate.toolkit}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="outline"
            disabled={!account || loading}
            onClick={async () => {
              if (!account) return;
              setLoading(true);
              setError("");
              try {
                const reply = await toolsRequest(
                  "available",
                  `available?accountId=${encodeURIComponent(account.id)}`,
                );
                setAvailable({ accountId: account.id, tools: reply.tools });
                changeSelection(
                  () =>
                    grants
                      .filter((grant) => grant.accountId === account.id)
                      .map((grant) => grant.toolSlug),
                  null,
                );
              } catch (reason) {
                setError(failureText(reason));
              } finally {
                setLoading(false);
              }
            }}
          >
            Voir les outils de ce compte
          </button>
        </>
      )}
      {account && available?.accountId === account.id && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (withdrawn.length) setAsking(true);
            else save();
          }}
        >
          <fieldset disabled={action.locked}>
            <legend>
              Outils de {account.alias} ({account.toolkit})
            </legend>
            {available.tools.some((tool) => tool.grantable) &&
              (() => {
                const remaining = Math.max(
                  0,
                  TOOL_LIMITS.grantsPerBot -
                    grants.filter((grant) => grant.toolkit !== account.toolkit)
                      .length,
                );
                return (
                  <div className="actions ez-tools-quick">
                    <button
                      type="button"
                      className="outline"
                      disabled={remaining === 0}
                      onClick={() => {
                        changeSelection(
                          () => quickChoice(available.tools, "read", remaining),
                          "read_only",
                        );
                      }}
                    >
                      Sélectionner les lectures
                    </button>
                    <button
                      type="button"
                      className="outline"
                      disabled={remaining === 0}
                      onClick={() => {
                        changeSelection(
                          () =>
                            quickChoice(available.tools, "propose", remaining),
                          "known",
                        );
                      }}
                    >
                      Lectures + écritures (max {remaining})
                    </button>
                  </div>
                );
              })()}
            {available.tools.map((tool) => (
              <label key={tool.slug} className="ez-tools-choice">
                <input
                  type="checkbox"
                  disabled={!tool.grantable}
                  checked={selected.includes(tool.slug)}
                  onChange={(event) => {
                    const { checked } = event.target;
                    changeSelection(
                      (current) =>
                        checked
                          ? [...current, tool.slug]
                          : current.filter((slug) => slug !== tool.slug),
                      null,
                    );
                  }}
                />
                <span>
                  <strong>{tool.slug}</strong> · {tool.name}
                  <small>
                    {tool.grantable ? tool.description : tool.reason}
                  </small>
                </span>
              </label>
            ))}
            {!available.tools.length && (
              <p>Ce compte ne propose aucun outil.</p>
            )}
            <p>
              Les droits de {bot.name} sur {account.toolkit} deviennent
              exactement cette sélection, avec ce compte seulement.
            </p>
            <button className="black" disabled={!selected.length}>
              Enregistrer les droits de {bot.name}
              <Check size={16} />
            </button>
          </fieldset>
          {asking && withdrawn.length > 0 && (
            <WithdrawalQuestion
              botName={bot.name}
              grants={withdrawn}
              locked={action.locked}
              onCancel={() => setAsking(false)}
              onConfirm={save}
            />
          )}
        </form>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {action.feedback}
    </section>
  );
}
