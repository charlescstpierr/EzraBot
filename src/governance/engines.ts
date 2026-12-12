import type { EngineKind } from "../../server/src/protocol";

/** Engine names, read by the Bots tabs of the main bundle without loading the governance page. */
export const ENGINE_LABELS: Record<EngineKind, string> = {
  codex: "Codex",
  claude: "Claude (CLI)",
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  local: "Local (Ollama / vLLM)",
  xai: "xAI (Grok)",
  compatible: "Passerelle OpenAI",
};
