import { expect, test } from "@playwright/test";
import type { ChannelStatus } from "../server/src/channel-protocol";
import type { IntegrationsConfigView } from "../server/src/integrations-config-protocol";
import type { BotView, EngineKind } from "../server/src/protocol";
import type { ProvidersConfigView } from "../server/src/provider-config-protocol";
import type { ToolsView } from "../server/src/tools-protocol";
import {
  accessGroups,
  type AccessInputs,
  type AccessRow,
} from "../src/access/model";
import { whereOf } from "../src/access/where";

// Fictitious configurations only: every address, name and count below is synthetic.

const bot = (id: string, name: string, extra: Partial<BotView> = {}) =>
  ({ id, name, engine: null, memoryScope: null, ...extra }) as BotView;
const MINO = bot("mino", "Mino");
const ATLAS = bot("atlas", "Atlas", { engine: "local" });

const engines = (configured: EngineKind[], fallback: EngineKind) =>
  (
    [
      "codex",
      "claude",
      "openai",
      "anthropic",
      "gemini",
      "local",
      "xai",
      "compatible",
    ] as const
  ).map((engine) => ({
    engine,
    configured: configured.includes(engine),
    isDefault: engine === fallback,
    state: null,
    models: [],
  }));
const NO_READS = {
  mcp: false,
  webSearch: false,
  browser: false,
  composio: false,
};

const providers = (
  entries: Partial<Record<EngineKind, Record<string, unknown>>>,
): ProvidersConfigView => ({
  vaultPersistent: true,
  decision: { configured: false, source: null, persistent: false, screenshots: false },
  providers: (
    ["openai", "anthropic", "gemini", "local", "xai", "compatible"] as const
  ).map((provider) => ({
    provider,
    configured: provider in entries,
    source: provider in entries ? "settings" : null,
    persistent: true,
    ...entries[provider],
  })),
});

const credential = { configured: false, source: null, persistent: false };
const integrations = (
  change: Partial<IntegrationsConfigView> = {},
): IntegrationsConfigView => ({
  vaultPersistent: true,
  channels: { telegram: credential, slack: credential },
  honcho: credential,
  webSearch: credential,
  budgets: [],
  podman: {
    configured: false,
    source: null,
    podmanBin: "podman",
    podmanAvailable: null,
  },
  mobile: {
    configured: false,
    source: null,
    running: false,
    allowedOrigins: [],
    lastError: null,
  },
  ...change,
});

const channel = (
  kind: ChannelStatus["kind"],
  change: Partial<ChannelStatus> = {},
): ChannelStatus => ({
  kind,
  configured: false,
  running: false,
  state: "unconfigured",
  allowlistCount: 0,
  maskedAllowlist: [],
  reason: null,
  lastError: null,
  enabled: false,
  botId: null,
  unknownOutboxCount: 0,
  accountRef: null,
  personalCount: 0,
  maskedPersonal: [],
  ...change,
});

const account = (
  id: string,
  toolkit: string,
  status: ToolsView["accounts"][number]["status"],
): ToolsView["accounts"][number] => ({
  id,
  toolkit,
  alias: `Compte ${toolkit} synthétique`,
  status,
  checkedAt: "2026-12-15T00:00:00Z",
});
const grant = (botId: string, toolkit: string, accountId: string) => ({
  id: `g-${toolkit}`,
  botId,
  toolkit,
  accountId,
  accountAlias: `Compte ${toolkit} synthétique`,
  toolSlug: `${toolkit.toUpperCase()}_ACTION`,
  version: "1",
  schemaSha256: "0".repeat(64),
  description: "",
  grantedAt: "2026-12-15T00:00:00Z",
});

const NO_TOOLS: ToolsView = {
  status: { state: "missing_key" },
  accounts: [],
  links: [],
  grants: {},
  proposals: [],
  sources: [],
  connections: [],
};

const base = (change: Partial<AccessInputs> = {}): AccessInputs => ({
  bot: MINO,
  bots: [MINO, ATLAS],
  activeBotId: "mino",
  memory: { state: "off" },
  tools: NO_TOOLS,
  diagnostics: { providers: engines(["codex"], "codex"), reads: NO_READS },
  providers: providers({}),
  integrations: integrations(),
  channels: [channel("telegram"), channel("slack")],
  voice: { dictation: false, speech: "none" },
  ...change,
});

const rows = (input: AccessInputs) =>
  new Map<string, AccessRow>(
    accessGroups(input)
      .flatMap((g) => g.rows)
      .map((r) => [r.id, r]),
  );
const row = (input: AccessInputs, id: string) => {
  const found = rows(input).get(id);
  if (!found) throw Error(`ligne absente : ${id}`);
  return found;
};

test("chaque ligne dit son état, sa destination, ses données et son réglage", () => {
  for (const r of rows(base()).values()) {
    expect(["on", "demand", "off"]).toContain(r.state);
    expect(r.status.length).toBeGreaterThan(0);
    expect(r.where.label.length).toBeGreaterThan(0);
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.control.label.length).toBeGreaterThan(0);
  }
  expect([...rows(base()).keys()]).toEqual([
    "engine",
    "memory",
    "web-search",
    "browser",
    "dictation",
    "speech",
    "channel-telegram",
    "channel-slack",
    "composio",
  ]);
});

test("configuration locale : le moteur et la recherche restent sur le PC ou le réseau privé", () => {
  const input = base({
    bot: ATLAS,
    diagnostics: {
      providers: engines(["local"], "local"),
      reads: { ...NO_READS, webSearch: true },
    },
    providers: providers({ local: { baseUrl: "http://127.0.0.1:11434/v1" } }),
    integrations: integrations({
      webSearch: {
        configured: true,
        source: "settings",
        persistent: true,
        provider: "searxng",
        baseUrl: "http://127.0.0.1:8888",
        local: true,
      },
    }),
  });
  expect(row(input, "engine")).toMatchObject({
    service: "Moteur d’Atlas : Local (Ollama / vLLM)",
    state: "on",
    status: "Actif, choisi pour ce Bot",
    where: { kind: "pc", label: "Ce PC" },
    control: { to: { page: "characters", botId: "atlas", settings: true } },
  });
  expect(row(input, "web-search").where).toEqual({
    kind: "pc",
    label: "Ce PC",
  });
  // localhost is a name: the view repeats the declaration and claims neither this PC nor a remote host.
  const named = base({
    ...input,
    integrations: integrations({
      webSearch: {
        configured: true,
        source: "settings",
        persistent: true,
        provider: "searxng",
        baseUrl: "http://localhost:8888",
        local: true,
      },
    }),
  });
  expect(row(named, "web-search").where).toEqual({
    kind: "unknown",
    label: "localhost, déclaré sur ce PC",
  });
});

test("une passerelle compatible avec un moteur local peut viser une adresse distante, et la vue le dit", () => {
  const input = base({
    diagnostics: {
      providers: engines(["compatible"], "compatible"),
      reads: NO_READS,
    },
    providers: providers({
      compatible: {
        preset: "litellm",
        baseUrl: "https://llm.exemple-distant.net/v1",
      },
    }),
  });
  expect(row(input, "engine").where).toEqual({
    kind: "remote",
    label: "LiteLLM · llm.exemple-distant.net",
  });
  const onPc = base({
    diagnostics: input.diagnostics,
    providers: providers({
      compatible: { preset: "litellm", baseUrl: "http://127.0.0.1:4000/v1" },
    }),
  });
  expect(row(onPc, "engine").where).toEqual({
    kind: "pc",
    label: "LiteLLM · Ce PC",
  });
});

test("configuration mixte : chaque moteur configuré a sa ligne, les autres sont nommés sans envoi", () => {
  const input = base({
    diagnostics: {
      providers: engines(["openai", "local", "compatible"], "openai"),
      reads: NO_READS,
    },
    providers: providers({
      openai: { baseUrl: "https://passerelle.exemple-distant.net/v1" },
      local: { baseUrl: "http://127.0.0.1:11434/v1" },
      compatible: { preset: "custom", baseUrl: "https://10.0.0.8/v1" },
    }),
  });
  const groups = accessGroups(input);
  expect(row(input, "engine")).toMatchObject({
    service: "Moteur de Mino : OpenAI",
    status: "Actif pour les conversations, moteur par défaut",
    where: { kind: "remote", label: "passerelle.exemple-distant.net" },
  });
  expect(row(input, "engine-doc")).toMatchObject({
    service: "Documents de Mino : Codex",
    state: "off",
    status: "Non configuré : aucun envoi",
  });
  expect(row(input, "engine-local")).toMatchObject({
    state: "on",
    status: "Utilisé par Atlas",
    where: { kind: "pc" },
  });
  expect(row(input, "engine-compatible")).toMatchObject({
    state: "off",
    status: "Configuré, aucun Bot ne l’utilise",
    where: { kind: "private", label: "Réseau privé · 10.0.0.8" },
  });
  expect(groups[0]?.note).toBe(
    "Non configurés, donc sans envoi : Codex, Claude (CLI), Anthropic, Gemini, xAI (Grok).",
  );
  // The provider's own address when nothing replaced it.
  const plain = base({
    diagnostics: input.diagnostics,
    providers: providers({ openai: {} }),
  });
  expect(row(plain, "engine").where).toEqual({
    kind: "remote",
    label: "api.openai.com",
  });
});

test("configuration incomplète : une destination illisible ou inconnue reste signalée comme telle", () => {
  const input = base({
    diagnostics: null,
    providers: null,
    integrations: null,
    channels: null,
    memory: { state: "ready", budget: null },
    bot: bot("mino", "Mino", {
      memoryScope: { label: "Projet", state: "active" },
    }),
  });
  expect(row(input, "engine")).toMatchObject({
    status: "État illisible",
    where: { kind: "unknown", label: "Inconnue, réglage illisible" },
  });
  expect(row(input, "memory").where.kind).toBe("unknown");
  expect(row(input, "web-search").where.kind).toBe("unknown");
  expect(row(input, "channel-telegram")).toMatchObject({
    status: "État illisible",
    where: { kind: "unknown" },
  });
  // Codex and Claude Code pick their own address: EzraBot never claims to know it.
  const cli = base({
    diagnostics: { providers: engines(["codex"], "codex"), reads: NO_READS },
  });
  expect(row(cli, "engine").where).toEqual({
    kind: "unknown",
    label: "Inconnue, choisie par Codex (OpenAI par défaut)",
  });
  // A setting without an address.
  const noAddress = base({
    diagnostics: {
      providers: engines(["compatible"], "compatible"),
      reads: NO_READS,
    },
    providers: providers({ compatible: { preset: "custom" } }),
  });
  expect(row(noAddress, "engine").where).toEqual({
    kind: "unknown",
    label: "Inconnue",
  });
});

test("la mémoire, les canaux et Composio suivent le Bot choisi", () => {
  const tools: ToolsView = {
    ...NO_TOOLS,
    status: { state: "ready" },
    accounts: [account("ca_1", "gmail", "ACTIVE")],
    grants: {
      atlas: [
        {
          id: "g1",
          botId: "atlas",
          toolkit: "gmail",
          accountId: "ca_1",
          accountAlias: "Compte synthétique",
          toolSlug: "GMAIL_SEND_EMAIL",
          version: "1",
          schemaSha256: "0".repeat(64),
          description: "",
          grantedAt: "2026-12-15T00:00:00Z",
        },
      ],
    },
  };
  const shared = {
    memory: { state: "ready" as const, budget: null },
    tools,
    integrations: integrations({
      honcho: {
        configured: true,
        source: "settings",
        persistent: true,
        baseUrl: "https://memoire.exemple-distant.net",
      },
    }),
    channels: [
      channel("telegram", {
        configured: true,
        running: true,
        state: "running",
        allowlistCount: 2,
        botId: "atlas",
      }),
      channel("slack", { configured: true, state: "stopped" }),
    ],
  };
  const mino = base(shared);
  const atlas = base({
    ...shared,
    bot: bot("atlas", "Atlas", {
      engine: "local",
      memoryScope: { label: "Atlas", state: "active" },
    }),
  });
  expect(row(mino, "memory")).toMatchObject({
    state: "off",
    status: "Coupée pour Mino",
    where: { kind: "remote", label: "memoire.exemple-distant.net" },
  });
  expect(row(atlas, "memory")).toMatchObject({
    state: "on",
    status: "Active",
  });
  expect(row(mino, "composio")).toMatchObject({
    state: "off",
    status: "Aucun droit pour Mino",
  });
  expect(row(atlas, "composio")).toMatchObject({
    state: "on",
    status: "Atlas peut agir sur gmail",
    where: { label: "backend.composio.dev, puis gmail" },
    control: { to: { page: "characters", botId: "atlas", settings: true } },
  });
  expect(row(mino, "channel-telegram")).toMatchObject({
    state: "on",
    status: "Actif, Atlas répond",
    where: { kind: "remote", label: "api.telegram.org" },
    data: "Messages de 2 contacts autorisés et réponses",
    control: { to: { page: "governance", tab: "channels" } },
  });
  expect(row(mino, "channel-slack")).toMatchObject({
    state: "off",
    status: "Arrêté",
  });
  expect(row(atlas, "engine").data).toContain("rappels de la mémoire longue");
  expect(row(mino, "engine").data).toContain("souvenirs du Bot");
});

test("une nouvelle lecture remplace l’ancienne : rien de l’état précédent ne reste", () => {
  const before = base({
    diagnostics: {
      providers: engines(["codex"], "codex"),
      reads: { ...NO_READS, webSearch: true },
    },
    integrations: integrations({
      webSearch: {
        configured: true,
        source: "settings",
        persistent: true,
        provider: "brave",
      },
    }),
  });
  expect(row(before, "web-search")).toMatchObject({
    state: "on",
    where: { label: "api.search.brave.com" },
  });
  const after = base({
    ...before,
    diagnostics: { ...before.diagnostics!, reads: NO_READS },
    integrations: integrations(),
  });
  expect(row(after, "web-search")).toMatchObject({
    state: "off",
    status: "Coupée",
    where: { kind: "none", label: "Aucune" },
    data: "Rien",
  });
  expect(JSON.stringify(accessGroups(after))).not.toContain("brave");
});

test("la voix est à la demande et sa destination reste inconnue tant que le navigateur ne la dit pas", () => {
  const input = base({ voice: { dictation: true, speech: "remote" } });
  expect(row(input, "dictation")).toMatchObject({
    state: "demand",
    where: { kind: "unknown", label: "Inconnue, service vocal du navigateur" },
    control: { to: null },
  });
  expect(row(input, "speech").where.kind).toBe("unknown");
  expect(
    row(base({ voice: { dictation: false, speech: "local" } }), "speech").where,
  ).toEqual({ kind: "pc", label: "Cet appareil" });
});

test("une adresse n’est montrée que par son hôte", () => {
  expect(whereOf("https://srv.exemple-distant.net/v1/chemin?x=1")).toEqual({
    kind: "remote",
    label: "srv.exemple-distant.net",
  });
  for (const host of [
    "192.168.1.4",
    "172.20.0.1",
    "100.101.1.2",
    "10.0.0.8",
    "169.254.1.1",
    "[fc00::1]",
    "[fd12:3456::1]",
    "[fe80::1]",
    "[::ffff:10.0.0.8]",
  ])
    expect(whereOf(`https://${host}/`).kind, host).toBe("private");
  for (const host of ["127.0.0.2", "[::1]", "[::ffff:127.0.0.1]"])
    expect(whereOf(`http://${host}:8080/`).kind, host).toBe("pc");
  expect(whereOf("pas une adresse").kind).toBe("unknown");
});

test("seules les plages littérales comptent : un nom ou une adresse voisine reste hors du PC", () => {
  expect(whereOf("https://127.example.invalid/v1")).toEqual({
    kind: "remote",
    label: "127.example.invalid",
  });
  expect(whereOf("https://[fc::1]/")).toEqual({
    kind: "remote",
    label: "[fc::1]",
  });
  for (const host of [
    "172.32.0.1",
    "8.8.8.8",
    "100.200.1.1",
    "[fe00::1]",
    "[2001:db8::1]",
    "nas.local",
    "pc.tail0000.ts.net",
    "service.internal",
    "10.0.0.8.exemple-distant.net",
  ])
    expect(whereOf(`https://${host}/`).kind, host).toBe("remote");
  // A SearXNG declared local but named by a literal loopback address really is on this PC.
  const literal = base({
    integrations: integrations({
      webSearch: {
        configured: true,
        source: "settings",
        persistent: true,
        provider: "searxng",
        baseUrl: "http://127.0.0.1:8888",
        local: true,
      },
    }),
  });
  expect(row(literal, "web-search").where).toEqual({
    kind: "pc",
    label: "Ce PC",
  });
});

const SHOWN = (r: AccessRow) => ({
  state: r.state,
  where: r.where.label,
  data: r.data,
});

test("un diagnostic absent donne un état inconnu, jamais Actif, Inactif, Aucune ou Rien", () => {
  const input = base({
    diagnostics: null,
    integrations: integrations({
      webSearch: { configured: false, source: null, persistent: false },
    }),
    channels: null,
  });
  for (const id of [
    "engine",
    "web-search",
    "browser",
    "channel-telegram",
    "channel-slack",
  ]) {
    const r = row(input, id);
    expect(r.state, id).toBe("unknown");
    expect(r.where.kind, id).toBe("unknown");
    expect(r.where.label, id).not.toBe("Aucune");
    expect(r.data, id).not.toMatch(/^Rien/);
  }
  // A known setting keeps its real destination while the state stays unknown.
  const brave = base({
    diagnostics: null,
    integrations: integrations({
      webSearch: {
        configured: true,
        source: "env",
        persistent: true,
        provider: "brave",
      },
    }),
  });
  expect(SHOWN(row(brave, "web-search"))).toEqual({
    state: "unknown",
    where: "api.search.brave.com",
    data: "Inconnues tant que l’état reste illisible",
  });
});

test("un réglage absent ne contredit pas un diagnostic actif", () => {
  const input = base({
    diagnostics: {
      providers: engines(["openai"], "openai"),
      reads: { ...NO_READS, webSearch: true },
    },
    providers: providers({}),
    integrations: integrations(),
    channels: [
      channel("telegram", { running: true, state: "running" }),
      channel("slack"),
    ],
  });
  expect(row(input, "engine")).toMatchObject({
    state: "on",
    where: { kind: "unknown" },
  });
  expect(row(input, "web-search")).toMatchObject({
    state: "on",
    where: { kind: "unknown" },
  });
  expect(row(input, "channel-telegram")).toMatchObject({
    state: "on",
    where: { kind: "remote", label: "api.telegram.org" },
  });
});

test("sans moteur choisi, un Bot parle par le moteur par défaut et écrit ses documents avec Codex", () => {
  const NOVA = bot("nova", "Nova");
  const diagnostics = {
    providers: engines(["codex", "local"], "local"),
    reads: NO_READS,
  };
  const input = base({
    bots: [MINO, ATLAS, NOVA],
    diagnostics,
    providers: providers({ local: { baseUrl: "http://127.0.0.1:11434/v1" } }),
  });
  expect(row(input, "engine")).toMatchObject({
    service: "Moteur de Mino : Local (Ollama / vLLM)",
    state: "on",
    status: "Actif pour les conversations, moteur par défaut",
    where: { kind: "pc" },
  });
  expect(row(input, "engine-doc")).toMatchObject({
    service: "Documents de Mino : Codex",
    state: "on",
    status: "Actif pour les documents",
    where: { kind: "unknown" },
  });
  // Codex is never shown idle while it writes the documents of a Bot.
  for (const r of rows(input).values())
    if (r.service.includes("Codex")) expect(r.state, r.id).toBe("on");
  // Viewed from a pinned Bot, both uses of the others stay visible.
  const atlas = base({ ...input, bot: ATLAS });
  expect(rows(atlas).has("engine-doc")).toBe(false);
  expect(row(atlas, "engine")).toMatchObject({
    service: "Moteur d’Atlas : Local (Ollama / vLLM)",
    status: "Actif, choisi pour ce Bot",
  });
  expect(row(atlas, "engine-codex")).toMatchObject({
    state: "on",
    status: "Documents de Mino, Nova",
  });
  // A pinned engine serves both uses.
  const pinned = base({ ...input, bot: ATLAS, bots: [ATLAS] });
  expect(row(pinned, "engine-codex")).toMatchObject({
    state: "off",
    status: "Configuré, aucun Bot ne l’utilise",
  });
  // Without Codex, the documents of an unpinned Bot send nothing.
  const noCodex = base({
    ...input,
    diagnostics: { providers: engines(["local"], "local"), reads: NO_READS },
  });
  expect(row(noCodex, "engine-doc")).toMatchObject({
    state: "off",
    status: "Non configuré : aucun envoi",
    where: { kind: "none" },
  });
  // A default engine other than Codex used by others for conversations only.
  const openai = base({
    bot: bot("atlas", "Atlas", { engine: "codex" }),
    bots: [MINO, bot("atlas", "Atlas", { engine: "codex" })],
    diagnostics: {
      providers: engines(["codex", "openai"], "openai"),
      reads: NO_READS,
    },
    providers: providers({ openai: {} }),
  });
  expect(row(openai, "engine-openai").status).toBe("Conversations de Mino");
});

test("la mémoire longue couvre tous les fils du Bot, pas seulement le fil ouvert", () => {
  const input = base({
    bot: bot("atlas", "Atlas", {
      memoryScope: { label: "Atlas", state: "active" },
    }),
    memory: { state: "ready", budget: null },
  });
  const data = row(input, "memory").data;
  expect(data).toContain("fils d’Atlas");
  expect(data).not.toContain("ce fil");
});

test("Composio n’agit qu’avec un compte actif : un compte expiré ou absent ne donne aucun droit actif", () => {
  const tools = (accounts: ToolsView["accounts"]): ToolsView => ({
    ...NO_TOOLS,
    status: { state: "ready" },
    accounts,
    grants: {
      mino: [grant("mino", "gmail", "ca_g"), grant("mino", "slack", "ca_s")],
    },
  });
  for (const accounts of [
    [account("ca_g", "gmail", "EXPIRED"), account("ca_s", "slack", "REVOKED")],
    [],
  ]) {
    const r = row(base({ tools: tools(accounts) }), "composio");
    expect(r.state).toBe("off");
    expect(r.status).toBe("Aucun droit actif : reconnectez gmail, slack");
    expect(r.where).toEqual({ kind: "none", label: "Aucune" });
    expect(r.data).toBe("Rien tant qu’aucun compte n’est actif");
  }
  const partly = row(
    base({
      tools: tools([
        account("ca_g", "gmail", "ACTIVE"),
        account("ca_s", "slack", "EXPIRED"),
      ]),
    }),
    "composio",
  );
  expect(partly).toMatchObject({
    state: "on",
    status: "Mino peut agir sur gmail",
    where: { kind: "remote", label: "backend.composio.dev, puis gmail" },
  });
});

test("le Navigateur des Bots se règle dans Intégrations, où vit Podman", () => {
  expect(row(base(), "browser").control).toEqual({
    label: "Intégrations › Podman",
    to: { page: "governance", tab: "integrations" },
  });
});

test("localhost est un nom : la vue ne le dit ni sur ce PC ni hors de ce PC", () => {
  for (const host of ["localhost", "app.localhost"])
    expect(whereOf(`http://${host}:8888/v1`)).toEqual({
      kind: "unknown",
      label: `${host}, non vérifié`,
    });
});
