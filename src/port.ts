import type {
  Command,
  CommandResult,
  RefusalCode,
} from "../server/src/protocol";
import type {
  PcView,
  ToolCommand,
  ToolRefusalCode,
  ToolResult,
} from "../server/src/tools-protocol";
import type {
  MemoryCommand,
  MemoryRefusalCode,
  MemoryResult,
} from "../server/src/memory-protocol";
import type {
  AgentCommand,
  AgentRefusalCode,
  AgentsView,
} from "../server/src/agent-protocol";
import type { SegmentId } from "./characters/segments";

export type Outcome<V, R, C extends string> =
  | { kind: "accepted"; view: V; result: R; replayed: boolean }
  | { kind: "refused"; view: V; code: C; message: string }
  | { kind: "rejected"; status: number; message: string }
  | { kind: "unknown"; message: string };
export type AppOutcome = Outcome<PcView, CommandResult, RefusalCode>;
export type ToolsOutcome = Outcome<PcView, ToolResult, ToolRefusalCode>;
export type MemoryOutcome = Outcome<PcView, MemoryResult, MemoryRefusalCode>;
export type AgentsOutcome = Outcome<
  AgentsView,
  { id: string },
  AgentRefusalCode
>;
export type AppRunOptions = {
  desktopModeRef?: string | null;
};
export type CommandRunner = {
  app(command: Command, options?: AppRunOptions): Promise<AppOutcome>;
  agents(command: AgentCommand): Promise<AgentsOutcome>;
  /** Connected services: rights and decisions. PC only. */
  tools(command: ToolCommand): Promise<ToolsOutcome>;
  /** The Honcho project of a character: consent, declarations, exclusion, forget. PC only. */
  memory(command: MemoryCommand): Promise<MemoryOutcome>;
};
export type Route =
  | {
      page: "chat";
      botId: string;
      messageId?: string;
      /** A saved document version picked in the reader, to prepare a service action from it in this chat. */
      source?: { workId: string; versionId: string };
      /** Starts the dictation once the thread shows, for « Parler à » on a Bot's card. Any other route drops it. */
      dictate?: true;
    }
  | { page: "document"; workId: string; versionId?: string }
  | { page: "missions"; missionId?: string }
  | { page: "projects" }
  | {
      page: "characters";
      botId?: string;
      /** Opens the settings of the Bot in its page, for a link that leads to its engine, rights or memory. */
      settings?: true;
      /** Opens the page of the Bot on this segment, for a shortcut of its card. */
      segment?: SegmentId;
      /** Opens the sheet « Choisir un modèle » over the list, for a link that creates a Bot. */
      create?: true;
    }
  | { page: "carnet" }
  | { page: "routines"; routineId?: string }
  | { page: "events"; subscriptionId?: string }
  | { page: "results" }
  | { page: "inbox" }
  | {
      page: "governance";
      tab?: "skills" | "providers" | "integrations" | "channels";
    }
  | { page: "browser"; sessionId?: string };
export type Port = {
  view: PcView;
  agents: AgentsView | null;
  run: CommandRunner;
  go(route: Route): void;
  /** Reads the view again now, for a change the server made outside a command. */
  refresh?(): void;
};
export type { MissionResponse } from "../server/src/agent-protocol";
