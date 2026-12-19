/**
 * Lazy-loaded Zod schemas for non-startup API routes (governance, tools, memory provenance, providers, channels).
 * Kept out of the initial chat entry bundle via dynamic `import("./api-schemas")` in `src/api.ts`.
 */
export { DiagnosticsSchema } from "../server/src/protocol";
export { ToolResultSchema, ToolsReplySchema } from "../server/src/tools-protocol";
export { MemoryResultSchema, ProvenanceSchema } from "../server/src/memory-protocol";
export {
  DecisionCheckReplySchema,
  ProvidersConfigReplySchema,
  XaiOAuthReplySchema,
} from "../server/src/provider-config-protocol";
export { ChannelsReplySchema } from "../server/src/channel-protocol";
