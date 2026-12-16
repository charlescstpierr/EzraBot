import type { ChannelStatus } from "../../server/src/channel-protocol";
import type { IntegrationsConfigView } from "../../server/src/integrations-config-protocol";
import type { MemoryView } from "../../server/src/memory-protocol";
import type {
  BotView,
  DiagnosticsSnapshot,
  EngineKind,
} from "../../server/src/protocol";
import type { ProvidersConfigView } from "../../server/src/provider-config-protocol";
import { COMPATIBLE_PRESETS } from "../../server/src/provider-presets";
import type { ToolsView } from "../../server/src/tools-protocol";
import { ENGINE_LABELS } from "../governance/engines";
import type { Route } from "../port";

/**
 * Where the data of one service goes. `none`: nothing is set up, so nothing leaves.
 * `unknown`: EzraBot cannot tell, and says so.
 */
export type Where = {
  kind: "pc" | "private" | "remote" | "unknown" | "none";
  label: string;
};

/** `demand`: sends only while the person uses it, such as the dictation. */
export type AccessState = "on" | "demand" | "off";

export type AccessRow = {
  id: string;
  service: string;
  state: AccessState;
  status: string;
  where: Where;
  data: string;
  /** The real setting that controls this service. A null route: the control is outside EzraBot. */
  control: { label: string; to: Route | null };
};

export type AccessGroup = { title: string; rows: AccessRow[]; note?: string };

export type VoiceFacts = {
  dictation: boolean;
  /** `none`: no French voice. `local`: every French voice runs on this device. */
  speech: "none" | "local" | "remote" | "unknown";
};

/** What the view reads. A null read is unknown: still loading, or it failed. An old answer is never kept. */
export type AccessInputs = {
  bot: BotView;
  bots: BotView[];
  activeBotId: string;
  memory: MemoryView["status"];
  tools: ToolsView;
  diagnostics: Pick<DiagnosticsSnapshot, "providers" | "reads"> | null;
  providers: ProvidersConfigView | null;
  integrations: IntegrationsConfigView | null;
  channels: ChannelStatus[] | null;
  voice: VoiceFacts;
};

const UNKNOWN: Where = { kind: "unknown", label: "Inconnue" };
const NONE: Where = { kind: "none", label: "Aucune" };
const UNREADABLE: Where = {
  kind: "unknown",
  label: "Inconnue, réglage illisible",
};
const remote = (label: string): Where => ({ kind: "remote", label });

/** The address each engine reaches when nothing replaces it. The command-line engines choose their own. */
const ENGINE_DEFAULTS: Record<EngineKind, Where> = {
  codex: {
    kind: "unknown",
    label: "Inconnue, choisie par Codex (OpenAI par défaut)",
  },
  claude: {
    kind: "unknown",
    label: "Inconnue, choisie par Claude Code (Anthropic par défaut)",
  },
  openai: remote("api.openai.com"),
  anthropic: remote("api.anthropic.com"),
  gemini: remote("generativelanguage.googleapis.com"),
  xai: remote("api.x.ai"),
  local: UNKNOWN,
  compatible: UNKNOWN,
};

const PRIVATE_NAME = /\.(local|lan|internal|home\.arpa|ts\.net)$/;
const PRIVATE_V6 = /^\[f[cd][0-9a-f]{0,2}:/i;

function isPrivateV4(a: number, b: number): boolean {
  if (a === 10) return true;
  if (a === 192) return b === 168;
  if (a === 172) return b >= 16 && b <= 31;
  if (a === 100) return b >= 64 && b <= 127;
  return a === 169 && b === 254;
}

function isPrivateHost(host: string): boolean {
  if (PRIVATE_NAME.test(host) || PRIVATE_V6.test(host)) return true;
  const [a = -1, b = -1, ...rest] = host.split(".").map(Number);
  return (
    rest.length === 2 &&
    [a, b, ...rest].every(Number.isInteger) &&
    isPrivateV4(a, b)
  );
}

/** Names an address by its host only: never a path, a query or an identifier. */
export function whereOf(address: string | undefined): Where {
  if (!address) return UNKNOWN;
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return UNKNOWN;
  }
  if (host === "localhost" || host === "[::1]" || /^127\./.test(host))
    return { kind: "pc", label: "Ce PC" };
  if (isPrivateHost(host))
    return { kind: "private", label: `Réseau privé · ${host}` };
  return remote(host);
}

function engineWhere(
  kind: EngineKind,
  providers: ProvidersConfigView | null,
): Where {
  if (kind === "codex" || kind === "claude") return ENGINE_DEFAULTS[kind];
  if (!providers) return UNREADABLE;
  const entry = providers.providers.find((p) => p.provider === kind);
  if (!entry?.configured) return NONE;
  const where = entry.baseUrl ? whereOf(entry.baseUrl) : ENGINE_DEFAULTS[kind];
  const preset = kind === "compatible" ? entry.preset : undefined;
  if (!preset || preset === "custom") return where;
  return {
    ...where,
    label: `${COMPATIBLE_PRESETS[preset].label} · ${where.label}`,
  };
}

/** « de Mino », « d’Atlas ». */
const of = (name: string) =>
  /^[aeiouyhàâéèêëîïôûü]/i.test(name) ? `d’${name}` : `de ${name}`;
const names = (bots: BotView[]) => bots.map((b) => b.name).join(", ");
const PROVIDERS: AccessRow["control"] = {
  label: "Fournisseurs IA",
  to: { page: "governance", tab: "providers" },
};
const INTEGRATIONS: AccessRow["control"] = {
  label: "Intégrations",
  to: { page: "governance", tab: "integrations" },
};

function ownEngineRow(
  input: AccessInputs,
  providers: NonNullable<AccessInputs["diagnostics"]>["providers"],
  own: EngineKind | null,
): AccessRow {
  const { bot } = input;
  const configured = providers.some((p) => p.engine === own && p.configured);
  const memories = bot.memoryScope
    ? "rappels de la mémoire longue"
    : "souvenirs du Bot";
  const label = own ? ` : ${ENGINE_LABELS[own]}` : "";
  let status = "Non configuré : aucun envoi";
  if (configured)
    status = bot.engine
      ? "Actif, choisi pour ce Bot"
      : "Actif, moteur par défaut";
  return {
    id: "engine",
    service: `Moteur ${of(bot.name)}${label}`,
    state: configured ? "on" : "off",
    status,
    where: own && configured ? engineWhere(own, input.providers) : NONE,
    data: `Messages du fil, instructions, ${memories}, pièces jointes et prénom du profil`,
    control: {
      label: `Choisir le moteur ${of(bot.name)}`,
      to: { page: "characters", botId: bot.id },
    },
  };
}

function engineGroup(input: AccessInputs): AccessGroup {
  const { bot, bots, diagnostics, providers } = input;
  if (!diagnostics)
    return {
      title: "Moteurs",
      rows: [
        {
          id: "engine",
          service: `Moteur ${of(bot.name)}`,
          state: "on",
          status: "État illisible",
          where: UNREADABLE,
          data: "Inconnues tant que l’état des moteurs reste illisible",
          control: PROVIDERS,
        },
      ],
    };
  const fallback =
    diagnostics.providers.find((p) => p.isDefault)?.engine ?? null;
  const engineOf = (b: BotView) => b.engine ?? fallback;
  const own = engineOf(bot);
  const rows = [ownEngineRow(input, diagnostics.providers, own)];
  for (const p of diagnostics.providers) {
    if (!p.configured || p.engine === own) continue;
    const users = bots.filter((b) => engineOf(b) === p.engine);
    rows.push({
      id: `engine-${p.engine}`,
      service: ENGINE_LABELS[p.engine],
      state: users.length ? "on" : "off",
      status: users.length
        ? `Utilisé par ${names(users)}`
        : "Configuré, aucun Bot ne l’utilise",
      where: engineWhere(p.engine, providers),
      data: users.length
        ? "Messages et contexte des Bots qui l’utilisent"
        : "Rien tant qu’aucun Bot ne l’utilise",
      control: PROVIDERS,
    });
  }
  const idle = diagnostics.providers
    .filter((p) => !p.configured)
    .map((p) => ENGINE_LABELS[p.engine]);
  const note = idle.length
    ? { note: `Non configurés, donc sans envoi : ${idle.join(", ")}.` }
    : {};
  return { title: "Moteurs", rows, ...note };
}

type Scope = NonNullable<BotView["memoryScope"]>;
const SCOPE_STATUS: Record<Scope["state"], string> = {
  preparing: "En préparation",
  active: "Active",
  withdrawal_pending: "Retrait en cours",
  withdrawal_unverified: "Retrait à vérifier",
  reset_pending: "Remise à zéro en cours",
};

function honchoWhere(integrations: IntegrationsConfigView | null): Where {
  if (!integrations) return UNREADABLE;
  return integrations.honcho.baseUrl
    ? whereOf(integrations.honcho.baseUrl)
    : UNKNOWN;
}

function memoryRow({ bot, memory, integrations }: AccessInputs): AccessRow {
  const service = `Mémoire longue ${of(bot.name)} (Honcho)`;
  const control: AccessRow["control"] = {
    label: `Mémoire ${of(bot.name)}`,
    to: { page: "characters", botId: bot.id },
  };
  if (memory.state === "off")
    return {
      id: "memory",
      service,
      state: "off",
      status: "Non configurée",
      where: NONE,
      data: "Rien",
      control: INTEGRATIONS,
    };
  const where = honchoWhere(integrations);
  const scope = bot.memoryScope;
  if (!scope)
    return {
      id: "memory",
      service,
      state: "off",
      status: `Coupée pour ${bot.name}`,
      where,
      data: "Rien tant que vous ne l’activez pas",
      control,
    };
  const sending = scope.state === "active" || scope.state === "preparing";
  return {
    id: "memory",
    service,
    state: sending ? "on" : "off",
    status: SCOPE_STATUS[scope.state],
    where,
    data: sending
      ? "Vos demandes dans ce fil depuis votre accord, et les déclarations retenues"
      : "Rien de nouveau",
    control,
  };
}

function searchWhere(integrations: IntegrationsConfigView | null): Where {
  if (!integrations) return UNREADABLE;
  const search = integrations.webSearch;
  if (!search.configured) return NONE;
  if (search.provider === "brave") return remote("api.search.brave.com");
  if (search.provider === "tavily") return remote("api.tavily.com");
  const where = whereOf(search.baseUrl);
  // The person said this SearXNG runs on this machine or its private network.
  if (search.local && where.kind === "remote")
    return { kind: "private", label: `Réseau privé · ${where.label}` };
  return where;
}

const readLabel = (offered: boolean | null, on: string, off: string) => {
  if (offered === null) return "État illisible";
  return offered ? on : off;
};

function webRows({ integrations, diagnostics }: AccessInputs): AccessRow[] {
  const search = diagnostics?.reads.webSearch ?? null;
  const browser = diagnostics?.reads.browser ?? null;
  return [
    {
      id: "web-search",
      service: "Recherche web",
      state: search ? "on" : "off",
      status: readLabel(search, "Active", "Coupée"),
      where: searchWhere(integrations),
      data: search ? "Requêtes écrites par les Bots" : "Rien",
      control: INTEGRATIONS,
    },
    {
      id: "browser",
      service: "Navigateur des Bots",
      state: browser ? "on" : "off",
      status: readLabel(browser, "Disponible", "Coupé"),
      where: browser ? remote("Sites que vous laissez ouvrir") : NONE,
      data: browser
        ? "Adresses visitées, clics et saisies que vous approuvez"
        : "Rien",
      control: { label: "Navigateur des Bots", to: { page: "browser" } },
    },
  ];
}

const SPEECH_WHERE: Record<VoiceFacts["speech"], Where> = {
  none: NONE,
  local: { kind: "pc", label: "Cet appareil" },
  remote: {
    kind: "unknown",
    label: "Inconnue, voix en ligne du navigateur possible",
  },
  unknown: UNKNOWN,
};

function voiceRows({ voice }: AccessInputs): AccessRow[] {
  const control = { label: "Micro et voix : réglages du navigateur", to: null };
  const silent = voice.speech === "none";
  return [
    {
      id: "dictation",
      service: "Dictée vocale",
      state: voice.dictation ? "demand" : "off",
      status: voice.dictation
        ? "Quand vous touchez le micro"
        : "Indisponible ici",
      where: voice.dictation
        ? { kind: "unknown", label: "Inconnue, service vocal du navigateur" }
        : NONE,
      data: voice.dictation ? "Votre voix pendant la dictée" : "Rien",
      control,
    },
    {
      id: "speech",
      service: "Lecture à voix haute",
      state: silent ? "off" : "demand",
      status: silent ? "Aucune voix française" : "Quand vous la lancez",
      where: SPEECH_WHERE[voice.speech],
      data: silent ? "Rien" : "Texte de la réponse lue",
      control,
    },
  ];
}

const CHANNELS = {
  telegram: { label: "Telegram", host: "api.telegram.org" },
  slack: { label: "Slack", host: "slack.com" },
} as const;
const CHANNELS_CONTROL: AccessRow["control"] = {
  label: "Canaux externes",
  to: { page: "governance", tab: "channels" },
};

function channelStatus(channel: ChannelStatus, answering: string): string {
  if (channel.state === "running") return `Actif, ${answering} répond`;
  return channel.configured ? "Arrêté" : "Non configuré";
}

function channelRow(
  kind: keyof typeof CHANNELS,
  { channels, bots, activeBotId }: AccessInputs,
): AccessRow {
  const { label, host } = CHANNELS[kind];
  const channel = channels?.find((c) => c.kind === kind);
  if (!channel)
    return {
      id: `channel-${kind}`,
      service: label,
      state: "off",
      status: "État illisible",
      where: UNREADABLE,
      data: "Inconnues",
      control: CHANNELS_CONTROL,
    };
  const answering =
    bots.find((b) => b.id === (channel.botId ?? activeBotId))?.name ?? "un Bot";
  const running = channel.state === "running";
  const contacts = channel.allowlistCount;
  const plural = contacts > 1 ? "s" : "";
  return {
    id: `channel-${kind}`,
    service: label,
    state: running ? "on" : "off",
    status: channelStatus(channel, answering),
    where: channel.configured ? remote(host) : NONE,
    data: running
      ? `Messages de ${contacts} contact${plural} autorisé${plural} et réponses`
      : "Rien",
    control: CHANNELS_CONTROL,
  };
}

function composioRow({ bot, tools }: AccessInputs): AccessRow {
  const service = "Services connectés (Composio)";
  const control: AccessRow["control"] = {
    label: `Droits ${of(bot.name)}`,
    to: { page: "characters", botId: bot.id },
  };
  if (tools.status.state !== "ready")
    return {
      id: "composio",
      service,
      state: "off",
      status: "Non configuré",
      where: NONE,
      data: "Rien",
      control,
    };
  const kits = [
    ...new Set((tools.grants[bot.id] ?? []).map((g) => g.toolkit)),
  ].join(", ");
  return {
    id: "composio",
    service,
    state: kits ? "on" : "off",
    status: kits
      ? `${bot.name} peut agir sur ${kits}`
      : `Aucun droit pour ${bot.name}`,
    where: remote(
      kits ? `backend.composio.dev, puis ${kits}` : "backend.composio.dev",
    ),
    data: kits
      ? "Actions que vous approuvez et lectures permises"
      : "Rien pour ce Bot",
    control,
  };
}

/** Every service that can send data off this PC, for one Bot. A pure function of the current reads. */
export function accessGroups(input: AccessInputs): AccessGroup[] {
  return [
    engineGroup(input),
    { title: "Mémoire et Web", rows: [memoryRow(input), ...webRows(input)] },
    { title: "Voix", rows: voiceRows(input) },
    {
      title: "Canaux et services",
      rows: [
        channelRow("telegram", input),
        channelRow("slack", input),
        composioRow(input),
      ],
    },
  ];
}
