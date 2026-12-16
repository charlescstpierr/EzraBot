/**
 * Where the data of one service goes. `none`: nothing is set up, so nothing leaves.
 * `unknown`: EzraBot cannot tell, and says so.
 */
export type Where = {
  kind: "pc" | "private" | "remote" | "unknown" | "none";
  label: string;
};

export const UNKNOWN: Where = { kind: "unknown", label: "Inconnue" };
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

/** Names an address by its host only: never a path, a query or an identifier. */
export function whereOf(address: string | undefined): Where {
  if (!address) return UNKNOWN;
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return UNKNOWN;
  }
  const range = rangeOf(host);
  if (range === "loopback") return { kind: "pc", label: "Ce PC" };
  if (range === "private")
    return { kind: "private", label: `Réseau privé · ${host}` };
  return remote(host);
}
