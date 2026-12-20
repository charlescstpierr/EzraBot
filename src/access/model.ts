import type { ChannelStatus } from "../../server/src/channel-protocol";
import type { IntegrationsConfigView } from "../../server/src/integrations-config-protocol";
import type { MemoryView } from "../../server/src/memory-protocol";
import type {
  BotView,
  DiagnosticsSnapshot,
  EngineKind,
} from "../../server/src/protocol";
import type { ProvidersConfigView } from "../../server/src/provider-config-protocol";
import type { ToolsView } from "../../server/src/tools-protocol";
import { ENGINE_LABELS } from "../governance/engines";
import type { Route } from "../port";
import {
  engineWhere,
  hostOf,
  NONE,
  remote,
  UNKNOWN,
  UNREADABLE,
  whereOf,
  type Where,
} from "./where";

/** `demand`: sends only while the person uses it, such as the dictation. `unknown`: its state could not be read. */
export type AccessState = "on" | "demand" | "off" | "unknown";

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

const UNREAD = "État illisible";
const UNREAD_DATA = "Inconnues tant que l’état reste illisible";
const unread = (
  id: string,
  service: string,
  control: AccessRow["control"],
): AccessRow => ({
  id,
  service,
  state: "unknown",
  status: UNREAD,
  where: UNREADABLE,
  data: UNREAD_DATA,
  control,
});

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

type Uses = Record<"chat" | "doc", EngineKind | null>;

/** A pinned engine serves both uses. Otherwise conversations take the default engine and documents take Codex. */
const usesOf = (b: BotView, fallback: EngineKind | null): Uses =>
  b.engine
    ? { chat: b.engine, doc: b.engine }
    : { chat: fallback, doc: "codex" };

/** « Utilisé par Atlas ; conversations de Mino ; documents de Nova », or null when no Bot uses it. */
function usersOf(
  engine: EngineKind,
  bots: BotView[],
  fallback: EngineKind | null,
): string | null {
  const pick = (test: (u: Uses) => boolean) =>
    names(bots.filter((b) => test(usesOf(b, fallback))));
  const both = pick((u) => u.chat === engine && u.doc === engine);
  const chat = pick((u) => u.chat === engine && u.doc !== engine);
  const doc = pick((u) => u.doc === engine && u.chat !== engine);
  const text = [
    both && `utilisé par ${both}`,
    chat && `conversations ${of(chat)}`,
    doc && `documents ${of(doc)}`,
  ]
    .filter(Boolean)
    .join(" ; ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : null;
}

function ownEngineRow(
  input: AccessInputs,
  providers: NonNullable<AccessInputs["diagnostics"]>["providers"],
  engine: EngineKind | null,
  use: keyof Uses | "both",
): AccessRow {
  const { bot } = input;
  const configured = providers.some((p) => p.engine === engine && p.configured);
  const memories = bot.memoryScope
    ? "rappels de la mémoire longue"
    : "souvenirs du Bot";
  const label = engine ? ` : ${ENGINE_LABELS[engine]}` : "";
  const ON: Record<typeof use, string> = {
    both: bot.engine ? "Actif, choisi pour ce Bot" : "Actif, moteur par défaut",
    chat: "Actif pour les conversations, moteur par défaut",
    doc: "Actif pour les documents",
  };
  return {
    id: use === "doc" ? "engine-doc" : "engine",
    service:
      use === "doc"
        ? `Documents ${of(bot.name)}${label}`
        : `Moteur ${of(bot.name)}${label}`,
    state: configured ? "on" : "off",
    status: configured ? ON[use] : "Non configuré : aucun envoi",
    where: engine && configured ? engineWhere(engine, input.providers) : NONE,
    data:
      use === "doc"
        ? "Demande, instructions et contenu des documents"
        : `Messages du fil, instructions, ${memories}, pièces jointes et prénom du profil`,
    control: {
      label: `Choisir le moteur ${of(bot.name)}`,
      to: { page: "characters", botId: bot.id, settings: true },
    },
  };
}

function engineGroup(input: AccessInputs): AccessGroup {
  const { bot, bots, diagnostics, providers } = input;
  if (!diagnostics)
    return {
      title: "Moteurs",
      rows: [unread("engine", `Moteur ${of(bot.name)}`, PROVIDERS)],
    };
  const fallback =
    diagnostics.providers.find((p) => p.isDefault)?.engine ?? null;
  const own = usesOf(bot, fallback);
  const rows =
    own.chat === own.doc
      ? [ownEngineRow(input, diagnostics.providers, own.chat, "both")]
      : [
          ownEngineRow(input, diagnostics.providers, own.chat, "chat"),
          ownEngineRow(input, diagnostics.providers, own.doc, "doc"),
        ];
  for (const p of diagnostics.providers) {
    if (!p.configured || p.engine === own.chat || p.engine === own.doc)
      continue;
    const users = usersOf(p.engine, bots, fallback);
    rows.push({
      id: `engine-${p.engine}`,
      service: ENGINE_LABELS[p.engine],
      state: users ? "on" : "off",
      status: users ?? "Configuré, aucun Bot ne l’utilise",
      where: engineWhere(p.engine, providers),
      data: users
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
    to: { page: "characters", botId: bot.id, settings: true },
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
      ? `Vos demandes dans les fils ${of(bot.name)} depuis votre accord, et les déclarations retenues`
      : "Rien de nouveau",
    control,
  };
}

/** `offered`: the diagnostics' answer, null when unread. "Aucune" only when they say the search is off. */
function searchWhere(
  integrations: IntegrationsConfigView | null,
  offered: boolean | null,
): Where {
  if (!integrations) return UNREADABLE;
  const search = integrations.webSearch;
  if (!search.configured) return offered === false ? NONE : UNKNOWN;
  if (search.provider === "brave") return remote("api.search.brave.com");
  if (search.provider === "tavily") return remote("api.tavily.com");
  const where = whereOf(search.baseUrl);
  // « local » about a name is the person's declaration, not a proof: the view names it as such.
  const host = hostOf(search.baseUrl);
  if (search.local && host && where.kind !== "pc")
    return { kind: "unknown", label: `${host}, déclaré sur ce PC` };
  return where;
}

type Shown = Pick<AccessRow, "status" | "where" | "data">;

/** One read of the diagnostics: on, off, or unknown when unread. An unread state keeps a destination the settings know. */
function readRow(
  offered: boolean | null,
  on: Shown,
  off: Shown,
  where = UNKNOWN,
): Shown & Pick<AccessRow, "state"> {
  if (offered === null)
    return { state: "unknown", status: UNREAD, where, data: UNREAD_DATA };
  return offered ? { state: "on", ...on } : { state: "off", ...off };
}

function webRows({ integrations, diagnostics }: AccessInputs): AccessRow[] {
  const search = diagnostics?.reads.webSearch ?? null;
  const browser = diagnostics?.reads.browser ?? null;
  const searchTo = searchWhere(integrations, search);
  return [
    {
      id: "web-search",
      service: "Recherche web",
      ...readRow(
        search,
        {
          status: "Active",
          where: searchTo,
          data: "Requêtes écrites par les Bots",
        },
        { status: "Coupée", where: searchTo, data: "Rien" },
        searchTo,
      ),
      control: INTEGRATIONS,
    },
    {
      id: "browser",
      service: "Navigateur des Bots",
      ...readRow(
        browser,
        {
          status: "Disponible",
          where: remote("Sites que vous laissez ouvrir"),
          data: "Adresses visitées, clics et saisies que vous approuvez",
        },
        { status: "Coupé", where: NONE, data: "Rien" },
      ),
      control: { label: "Intégrations › Podman", to: INTEGRATIONS.to },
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
  if (!channel) return unread(`channel-${kind}`, label, CHANNELS_CONTROL);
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
    where: channel.configured || running ? remote(host) : NONE,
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
    to: { page: "characters", botId: bot.id, settings: true },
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
  // Composio acts only through an ACTIVE account: a right on an expired or missing account does nothing.
  const active = new Set(
    tools.accounts.filter((a) => a.status === "ACTIVE").map((a) => a.id),
  );
  const grants = tools.grants[bot.id] ?? [];
  const kitsOf = (list: typeof grants) =>
    [...new Set(list.map((g) => g.toolkit))].join(", ");
  const kits = kitsOf(grants.filter((g) => active.has(g.accountId)));
  if (!kits && grants.length)
    return {
      id: "composio",
      service,
      state: "off",
      status: `Aucun droit actif : reconnectez ${kitsOf(grants)}`,
      where: NONE,
      data: "Rien tant qu’aucun compte n’est actif",
      control,
    };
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
