import type { EngineKind } from "../../server/src/protocol";
import type { ProvidersConfigView } from "../../server/src/provider-config-protocol";
import { COMPATIBLE_PRESETS } from "../../server/src/provider-presets";

/**
 * Where the data of one service goes. `none`: nothing is set up, so nothing leaves.
 * `unknown`: EzraBot cannot tell, and says so.
 */
export type Where = {
  kind: "pc" | "private" | "remote" | "unknown" | "none";
  label: string;
};

export const UNKNOWN: Where = { kind: "unknown", label: "Inconnue" };
export const NONE: Where = { kind: "none", label: "Aucune" };
export const UNREADABLE: Where = {
  kind: "unknown",
  label: "Inconnue, réglage illisible",
};

export const remote = (label: string): Where => ({ kind: "remote", label });

type Range = "loopback" | "private" | null;

/** 127/8 is loopback; 10/8, 172.16/12, 192.168/16, 100.64/10 (shared, such as Tailscale) and 169.254/16 are private. */
function v4Range(a: number, b: number): Range {
  if (a === 127) return "loopback";
  const priv =
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254);
  return priv ? "private" : null;
}

/** ::1 is loopback; fc00::/7 (unique local) and fe80::/10 (link) are private; ::ffff:a.b.c.d follows its IPv4 address. */
function v6Range(address: string): Range {
  if (address === "::1") return "loopback";
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) {
    const high = parseInt(mapped[1] ?? "", 16);
    return v4Range(high >> 8, high & 0xff);
  }
  const first = address.startsWith(":")
    ? 0
    : parseInt(address.split(":")[0] ?? "", 16);
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80)
    return "private";
  return null;
}

/**
 * The range of a literal address, from the host the URL parser gave: it writes every IPv4 address as four decimal
 * numbers and every IPv6 address in brackets. A name, even localhost, gets null: only its DNS answer says where it
 * goes, which is why the server refuses a name for the local engine.
 */
function rangeOf(host: string): Range {
  if (host.startsWith("[")) return v6Range(host.slice(1, -1));
  const parts = host.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))
    ? v4Range(Number(parts[0]), Number(parts[1]))
    : null;
}

/** The host of an address, or null when it does not parse. */
export function hostOf(address: string | undefined): string | null {
  if (!address) return null;
  try {
    return new URL(address).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Names an address by its host only: never a path, a query or an identifier. */
export function whereOf(address: string | undefined): Where {
  const host = hostOf(address);
  if (!host) return UNKNOWN;
  const range = rangeOf(host);
  if (range === "loopback") return { kind: "pc", label: "Ce PC" };
  if (range === "private")
    return { kind: "private", label: `Réseau privé · ${host}` };
  // Usually this PC, but only its DNS answer says so: neither here nor remote.
  if (host === "localhost" || host.endsWith(".localhost"))
    return { kind: "unknown", label: `${host}, non vérifié` };
  return remote(host);
}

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

/** For an engine the diagnostics report configured: a setting that says otherwise leaves the address unknown. */
export function engineWhere(
  kind: EngineKind,
  providers: ProvidersConfigView | null,
): Where {
  if (kind === "codex" || kind === "claude") return ENGINE_DEFAULTS[kind];
  if (!providers) return UNREADABLE;
  const entry = providers.providers.find((p) => p.provider === kind);
  if (!entry?.configured) return UNKNOWN;
  const where = entry.baseUrl ? whereOf(entry.baseUrl) : ENGINE_DEFAULTS[kind];
  const preset = kind === "compatible" ? entry.preset : undefined;
  if (!preset || preset === "custom") return where;
  return {
    ...where,
    label: `${COMPATIBLE_PRESETS[preset].label} · ${where.label}`,
  };
}
