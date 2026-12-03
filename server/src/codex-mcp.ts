import { z } from 'zod';

/**
 * `-c mcp_servers={}` leaves in place every server of the user's `config.toml`: Codex merges tables key by key.
 * Each server that `config/read` reports enabled is turned off by name on the next start instead.
 */

const MASKABLE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const McpServersSchema = z.object({ config: z.object({ mcp_servers: z.record(z.string(), z.unknown()).nullish() }) });

/** Thrown during a start that found MCP servers it can still turn off by name. */
export class McpServersEnabled extends Error {
  constructor(readonly names: readonly string[]) {
    super('mcp_servers');
  }
}

function enabledMcpServers(configRead: unknown): string[] {
  const parsed = McpServersSchema.safeParse(configRead);
  if (!parsed.success) return [];
  return Object.entries(parsed.data.config.mcp_servers ?? {})
    .filter(([, server]) => !(server !== null && typeof server === 'object' && 'enabled' in server && server.enabled === false))
    .map(([name]) => name);
}

/** Throws when another start with more masks could pass. A name that is not a bare TOML key is never masked: the start fails closed. */
export function requireMasked(configRead: unknown, masked: readonly string[]): void {
  const enabled = enabledMcpServers(configRead);
  if (enabled.some(name => !masked.includes(name)) && enabled.every(name => MASKABLE_NAME.test(name))) {
    throw new McpServersEnabled([...new Set([...masked, ...enabled])]);
  }
}

export function mcpMaskArgs(names: readonly string[]): string[] {
  return names.flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);
}
