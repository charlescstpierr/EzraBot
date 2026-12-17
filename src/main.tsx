import {
  Component,
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createRoot } from "react-dom/client";
// Global rules first: each view's own stylesheet comes after them in the bundle, so it wins every tie.
import "./style.css";
import {
  MessageCircle,
  Folder,
  BookOpen,
  Settings,
  Menu,
  Notebook,
  X,
  Sparkles,
  Users,
  CalendarClock,
  Bell,
  Search,
  type LucideIcon,
} from "lucide-react";
import type { CommandOf, MessageView } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import type { AgentsView, MissionStatus } from "../server/src/agent-protocol";
import { openDrafts, type KeyValueStorage } from "../server/web/drafts";
import { forgetSearch } from "../server/web/search";
import {
  createRunner,
  csrfToken,
  discardAttachment,
  getAppView,
  getAgentsView,
  openLive,
  profilePhotoUrl,
  uid,
} from "./api";
import {
  mergeReply,
  pruneReplies,
  type LiveReplies,
} from "../server/web/live-replies";
import type { CommandRunner, Port, Route } from "./port";
import {
  AgentOutboxProvider,
  AgentRecovery,
  OUTBOX_KEY,
  commandOwners,
  openAgentOutbox,
} from "./agent-outbox";
import { Mascot } from "./Mascot";
import { ChatPage } from "./chat";
import { storageWrite } from "./chat/pending";
import { forgetStaged } from "./chat/staged";
import { openSendBook } from "./chat/send-book";
import { SearchPage, type SearchState } from "./search";
import { TaskCard } from "./documents/card";
import { sourceChoice } from "./documents/source";
import { MissionProposal } from "./missions";
import { CarnetPage } from "./carnet";
import { ToolCards } from "./tools";
import { MemoryTrace } from "./memory";
import { buildNeedsYou } from "./needs-you/model";
// The pages loaded at first visit bring their stylesheets into react-app.css too, but after every static import.
// Imported here, they keep their place before the browser's, as when these pages were static.
import "./governance/style.css";
import "./characters/style.css";
import "./results/style.css";
import "./needs-you/style.css";
import "./routines/style.css";
import "./events/style.css";
import "./access/style.css";
import { BrowserSessionCard } from "./browser-session";
import { initLargeText, initTheme, useLargeText, useTheme } from "./theme";
type SecondaryPages = typeof import("./secondary-pages");
/** The module of the pages outside the chat, once it has loaded. */
let secondaryPages: SecondaryPages | null = null;
/**
 * A page outside the chat. They all load together from `/chunks/` at the first visit of any of them. Once that module
 * is in, every other page renders at once: a page that suspended would hide the previous page instead of closing it.
 */
function secondaryPage<K extends keyof SecondaryPages>(name: K) {
  return lazy(() => {
    const loaded = secondaryPages;
    if (loaded)
      // React reads a thenable that settles at once in the same render, with no fallback.
      return {
        then: (done: (page: { default: SecondaryPages[K] }) => void) =>
          done({ default: loaded[name] }),
      } as Promise<{ default: SecondaryPages[K] }>;
    return import("./secondary-pages").then((module) => {
      secondaryPages = module;
      return { default: module[name] };
    });
  });
}
const DocumentPanel = secondaryPage("DocumentPanel");
const MissionPanel = secondaryPage("MissionPanel");
const ProjectsPage = secondaryPage("ProjectsPage");
const CharactersPage = secondaryPage("CharactersPage");
const ResultsPage = secondaryPage("ResultsPage");
const NeedsYouPage = secondaryPage("NeedsYouPage");
const RoutinesPage = secondaryPage("RoutinesPage");
const EventsPage = secondaryPage("EventsPage");
const GovernancePage = secondaryPage("GovernancePage");
const MissionList = secondaryPage("MissionList");
const BrowserSessionPanel = secondaryPage("BrowserSessionPanel");
const PreferencesModalContent = secondaryPage("PreferencesModalContent");
const AccessOverview = secondaryPage("AccessOverview");
const loading = <div className="empty">Chargement…</div>;
type Panel = "search" | "attach" | "settings" | "computer" | "access";
const PANEL_TITLES: Record<Panel, string> = {
  search: "Recherche",
  attach: "Pièces jointes",
  settings: "Préférences",
  computer: "Ordinateur",
  access: "Droits et accès",
};
type Section =
  | "chat"
  | "inbox"
  | "missions"
  | "projects"
  | "results"
  | "carnet"
  | "characters"
  | "routines";
/** The menu entry and the phone tab that show a page as current: a document is one of the results, an event feeds a routine. */
function sectionOf(page: Route["page"]): Section | null {
  switch (page) {
    case "document":
      return "results";
    case "events":
      return "routines";
    case "governance":
    case "browser":
      return null;
    default:
      return page;
  }
}
const PHONE_TABS: readonly {
  id: Section;
  label: string;
  short: string;
  Icon: LucideIcon;
}[] = [
  { id: "chat", label: "Conversation", short: "Fil", Icon: MessageCircle },
  { id: "inbox", label: "À votre tour", short: "À toi", Icon: Bell },
  { id: "missions", label: "Missions", short: "Missions", Icon: Sparkles },
  {
    id: "results",
    label: "Tous mes résultats",
    short: "Résultats",
    Icon: BookOpen,
  },
];
const tabName = (short: string, label: string) =>
  label.toLowerCase().includes(short.toLowerCase())
    ? label
    : `${short}, ${label}`;

/** Without the live stream, or while something moves without a new revision, the page reads the view this often. */
const POLL_MS = 1200;
/** With the live stream, a slow reading still catches a change that sends no revision. */
const SLOW_POLL_MS = 15_000;
const ACTIVE_MISSION: ReadonlySet<MissionStatus> = new Set([
  "queued",
  "running",
  "stopping",
]);

function browserStorage(
  kind: "localStorage" | "sessionStorage",
): KeyValueStorage | null {
  try {
    return window[kind];
  } catch {
    return null;
  }
}
/** Keeps the send book working in this page when the browser refuses local storage. */
function pageStorage(): KeyValueStorage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}
/**
 * The send book's storage: localStorage only when each of its methods works. A browser may expose the object yet throw
 * a SecurityError (or a zero quota) on use; then the book keeps its sends in this page's memory and the POST still leaves.
 */
function bookStorage(): KeyValueStorage {
  const local = browserStorage("localStorage");
  const probe = "mino.send-book.probe";
  try {
    if (local) {
      local.setItem(probe, "1");
      local.getItem(probe);
      local.removeItem(probe);
      local.key(0);
      void local.length;
      return local;
    }
  } catch {
    // Refused storage: fall through to page memory.
  }
  return pageStorage();
}
class PageBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { resetKey: string }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey)
      this.setState({ failed: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="empty" role="alert">
        <h2>Impossible de charger cette vue.</h2>
        <p>L’application a peut-être été mise à jour. Rechargez la page.</p>
        <button className="black" onClick={() => location.reload()}>
          Recharger la page
        </button>
      </div>
    );
  }
}
function PanelFocus({ panel }: { panel: RefObject<HTMLElement | null> }) {
  useEffect(() => {
    panel.current
      ?.querySelector<HTMLElement>(
        ":is(button:not([disabled]),a[href],input:not([disabled]),textarea,select):not(.modal-close)",
      )
      ?.focus({ preventScroll: true });
  }, [panel]);
  return null;
}
function App() {
  const theme = useTheme();
  const largeText = useLargeText();
  const [view, setView] = useState<PcView | null>(null),
    [agents, setAgents] = useState<AgentsView | null>(null),
    [offline, setOffline] = useState(""),
    [error, setError] = useState(""),
    [sidebar, setSidebar] = useState(false),
    [dialog, setDialog] = useState<Panel | null>(null),
    [touring, setTouring] = useState(false),
    [search, setSearch] = useState<SearchState>({ query: "", position: 0 }),
    [attachSlot, setAttachSlot] = useState<HTMLElement | null>(null),
    [route, setRoute] = useState<Route>({ page: "chat", botId: "" });
  const unavailableBrowsers = useMemo(
    () => (route.page === "chat" ? new Set<string>() : undefined),
    [route.page],
  );
  const browserLive = useRef<{
    listeners: Set<() => void>;
    connected: boolean;
    unavailable: Set<string> | undefined;
  }>({ listeners: new Set(), connected: false, unavailable: undefined });
  useEffect(() => {
    browserLive.current.unavailable = unavailableBrowsers;
  }, [unavailableBrowsers]);
  const browserSignals = useMemo(
    () => ({
      subscribe(listener: () => void) {
        browserLive.current.listeners.add(listener);
        return () => {
          browserLive.current.listeners.delete(listener);
        };
      },
      live: () => browserLive.current.connected,
    }),
    [],
  );
  const [selectionPending, setSelectionPending] =
    useState<CommandOf<"bot.select"> | null>(null);
  /** Replies being written, by work. Each stays until the view shows its attempt ended. */
  const [live, setLive] = useState<LiveReplies>(() => new Map());
  const refresh = useRef<() => void>(() => {});
  const wakeAgents = useRef<() => void>(() => {});
  const watchingMissions = useRef(false);
  const drafts = useMemo(
    () =>
      openDrafts({
        local: browserStorage("localStorage"),
        session: browserStorage("sessionStorage"),
      }),
    [],
  );
  const retiredSpaces = useRef(new Set<string>()),
    currentSpace = useRef<string | null>(null);
  /** The newest app view shown. A live announcement older than it brings nothing. */
  const shownApp = useRef<{ spaceId: string; rev: number } | null>(null);
  /**
   * The server announces a command's revision on the live stream before it answers the command. While a command of
   * this page waits, announcements wait too (`held`). The revision its answer showed (`echo`) is then not read
   * again, once. Any other announcement, the same revision after a key change included, still reads the view.
   */
  const announcements = useRef({
    waiting: 0,
    streamId: 0,
    held: null as { rev: number; count: number } | null,
    echo: null as { rev: number; streamId: number } | null,
  });
  const settleAnnouncements = useRef<() => void>(() => {});
  const applyApp = useCallback(
    (next: PcView) => {
      if (retiredSpaces.current.has(next.spaceId)) return;
      if (
        currentSpace.current !== null &&
        currentSpace.current !== next.spaceId
      )
        retiredSpaces.current.add(currentSpace.current);
      currentSpace.current = next.spaceId;
      drafts.useSpace(next.spaceId);
      const shown = shownApp.current;
      if (shown?.spaceId !== next.spaceId || next.rev >= shown.rev)
        shownApp.current = { spaceId: next.spaceId, rev: next.rev };
      setView((previous) =>
        previous?.spaceId === next.spaceId && previous.rev > next.rev
          ? previous
          : next,
      );
    },
    [drafts],
  );
  const isAgentsMoving = useCallback(
    (next: AgentsView) =>
      next.engine.state === "starting" ||
      next.queue.length > 0 ||
      next.missions.some((m) => ACTIVE_MISSION.has(m.status)),
    [],
  );
  const applyAgents = useCallback(
    (next: AgentsView) => {
      setAgents((previous) =>
        previous && previous.rev > next.rev ? previous : next,
      );
      if (isAgentsMoving(next)) wakeAgents.current();
    },
    [isAgentsMoving],
  );
  const runner = useMemo<CommandRunner>(() => {
    const inner = createRunner({ app: applyApp, agents: applyAgents });
    return {
      ...inner,
      async app(command) {
        const live = announcements.current;
        const before = shownApp.current;
        const startStream = live.streamId;
        live.waiting++;
        try {
          const result = await inner.app(command);
          if (
            live.streamId === startStream &&
            result.kind === "accepted" &&
            !result.replayed &&
            result.view.spaceId === before?.spaceId &&
            result.view.rev > before.rev
          )
            live.echo = { rev: result.view.rev, streamId: startStream };
          return result;
        } finally {
          live.waiting--;
          if (!live.waiting) settleAnnouncements.current();
        }
      },
    };
  }, [applyApp, applyAgents]);
  useEffect(() => {
    const watching = route.page === "missions" || route.page === "inbox";
    watchingMissions.current = watching;
    if (watching) wakeAgents.current();
  }, [route.page]);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let agentsTimer: ReturnType<typeof setTimeout>;
    let polling = false;
    let pollingAgents = false;
    let again = false;
    let streaming = false;
    let seenHello = false;
    let sawDown = false;
    let appMoving = true;
    let agentsMoving = false;
    let awaitedRev = -1;
    let pollStartedAt = 0;

    function scheduleApp() {
      clearTimeout(timer);
      timer = setTimeout(poll, streaming && !appMoving ? SLOW_POLL_MS : POLL_MS);
    }

    function scheduleAgents() {
      clearTimeout(agentsTimer);
      if (!streaming || appMoving) return;
      if (!agentsMoving && !watchingMissions.current) return;
      agentsTimer = setTimeout(pollAgents, POLL_MS);
    }

    async function pollAgents() {
      if (abort.signal.aborted || polling || pollingAgents) return;
      if (!streaming || appMoving) return;
      if (!agentsMoving && !watchingMissions.current) return;
      pollingAgents = true;
      try {
        const next = await getAgentsView(abort.signal);
        if (abort.signal.aborted) return;
        agentsMoving = isAgentsMoving(next);
        applyAgents(next);
      } catch {
        agentsMoving = true;
      } finally {
        pollingAgents = false;
      }
      scheduleAgents();
    }

    async function poll() {
      if (abort.signal.aborted) return;
      if (polling) {
        again = true;
        return;
      }
      polling = true;
      again = false;
      pollStartedAt = Date.now();
      const responses = await Promise.allSettled([
        getAppView(abort.signal),
        getAgentsView(abort.signal),
      ]);
      if (abort.signal.aborted) {
        polling = false;
        return;
      }
      const [app, agent] = responses;
      if (app.status === "fulfilled") {
        applyApp(app.value);
        if (awaitedRev > app.value.rev) again = true;
      }
      awaitedRev = -1;
      if (agent.status === "fulfilled") {
        agentsMoving = isAgentsMoving(agent.value);
        applyAgents(agent.value);
      } else {
        agentsMoving = true;
      }
      appMoving =
        app.status !== "fulfilled" || app.value.engine.state === "starting";
      const failure = responses.find((r) => r.status === "rejected");
      setOffline(
        failure?.status === "rejected"
          ? failure.reason instanceof Error &&
            !(failure.reason instanceof TypeError)
            ? failure.reason.message
            : "Connexion au PC interrompue."
          : "",
      );
      polling = false;
      clearTimeout(timer);
      if (again) void poll();
      else {
        scheduleApp();
        scheduleAgents();
      }
    }
    refresh.current = () => {
      clearTimeout(timer);
      void poll();
    };
    wakeAgents.current = () => {
      agentsMoving = true;
      scheduleAgents();
    };
    void poll();
    const foreground = () => {
      if (!document.hidden) refresh.current();
    };
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("online", foreground);
    const live = announcements.current;
    function announce(rev: number, count = 1) {
      const echo = live.echo;
      live.echo = null;
      const skipped =
        echo !== null && echo.streamId === live.streamId && rev === echo.rev
          ? 1
          : 0;
      if (count > skipped && rev >= (shownApp.current?.rev ?? -1))
        refresh.current();
    }
    settleAnnouncements.current = () => {
      const held = live.held;
      live.held = null;
      if (held !== null) announce(held.rev, held.count);
    };
    const browserState = browserLive.current;
    const notifyBrowser = (clearUnavailable: boolean) => {
      if (clearUnavailable) browserState.unavailable?.clear();
      for (const listener of browserState.listeners) listener();
    };
    const closeLive = openLive({
      hello(rev, partials) {
        live.streamId++;
        live.echo = null;
        live.held = null;
        const reconnected = seenHello;
        const recovered = reconnected || sawDown;
        seenHello = true;
        sawDown = false;
        setLive(new Map(partials.map((p) => [p.workId, p])));
        streaming = true;
        browserState.connected = true;
        if (recovered) notifyBrowser(true);
        else if (!browserState.unavailable?.size && Date.now() - pollStartedAt > 150)
          notifyBrowser(false);
        if (polling) {
          if (reconnected || Date.now() - pollStartedAt > 150) again = true;
          else awaitedRev = Math.max(awaitedRev, rev);
        } else if (reconnected || rev !== shownApp.current?.rev) {
          refresh.current();
        } else {
          scheduleApp();
          scheduleAgents();
        }
      },
      rev(rev) {
        if (live.waiting) {
          if (live.held === null || rev > live.held.rev)
            live.held = { rev, count: 1 };
          else if (rev === live.held.rev) live.held.count++;
        } else {
          announce(rev);
        }
      },
      reply(partial) {
        setLive((previous) => mergeReply(previous, partial));
      },
      browser() {
        notifyBrowser(true);
      },
      down() {
        live.streamId++;
        live.echo = null;
        live.held = null;
        sawDown = true;
        browserState.connected = false;
        if (!streaming) return;
        streaming = false;
        clearTimeout(agentsTimer);
        refresh.current();
      },
    });
    return () => {
      browserState.connected = false;
      closeLive();
      abort.abort();
      clearTimeout(timer);
      clearTimeout(agentsTimer);
      refresh.current = () => {};
      wakeAgents.current = () => {};
      settleAnnouncements.current = () => {};
      document.removeEventListener("visibilitychange", foreground);
      window.removeEventListener("online", foreground);
    };
  }, [applyApp, applyAgents, isAgentsMoving]);
  useEffect(() => {
    if (!view) return;
    setLive((previous) => pruneReplies(previous, view.works));
  }, [view]);
  const space = view?.spaceId;
  const outbox = useMemo(
    () =>
      space === undefined
        ? null
        : openAgentOutbox({
            spaceId: space,
            storage: browserStorage("localStorage"),
            send: runner.agents,
          }),
    [space, runner],
  );
  const book = useMemo(
    () =>
      space === undefined
        ? null
        : openSendBook({
            spaceId: space,
            storage: bookStorage(),
            send: runner.app,
          }),
    [space, runner],
  );
  useEffect(() => {
    if (!view || !book) return;
    // A receipt whose work no longer runs has done its job: the book may retire it, then erase its text.
    book.settle(view.works);
  }, [view, book]);
  const shown = useRef({ view, agents });
  shown.current = { view, agents };
  const run = useMemo<CommandRunner | null>(
    () =>
      outbox && {
        app: runner.app,
        tools: runner.tools,
        memory: runner.memory,
        agents: (command) =>
          outbox.run(
            command,
            commandOwners(command, {
              messages: shown.current.view?.messages ?? [],
              missions: shown.current.agents?.missions ?? [],
            }),
          ),
      },
    [runner, outbox],
  );
  useEffect(() => {
    if (!outbox) return;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(OUTBOX_KEY)) outbox.sync();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [outbox]);
  useEffect(() => {
    // Typed drafts reach storage after a short pause. A page that closes or hides writes them now.
    const flush = () => drafts.flush();
    const hidden = () => {
      if (document.visibilityState === "hidden") drafts.flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [drafts]);
  useEffect(() => {
    if (!view) return;
    drafts.useSpace(view.spaceId);
    setRoute(
      view.activeBotId
        ? { page: "chat", botId: view.activeBotId }
        : { page: "characters" },
    );
    setDialog(null);
    setTouring(false);
    setSelectionPending(null);
  }, [space, drafts]);
  useEffect(() => {
    if (!view) return;
    const scopes = [
      ...view.purged.botIds.map((botId) => ({
        kind: "prompt" as const,
        botId,
      })),
      ...view.purged.workIds.map((workId) => ({
        kind: "version" as const,
        workId,
      })),
    ];
    drafts.purge(view.spaceId, scopes);
    outbox?.purge(view.purged.botIds);
    book?.purge(view.purged.botIds);
    if (scopes.length) {
      forgetSearch();
      for (const id of view.purged.botIds) {
        storageWrite(`mimobot:${view.spaceId}:${id}:draft`, null);
        storageWrite(`mimobot:${view.spaceId}:${id}:pending`, null);
        storageWrite(`mimobot:${view.spaceId}:${id}:thread`, null);
        for (const file of forgetStaged(`mimobot:${view.spaceId}:${id}:files:`))
          void discardAttachment(file);
      }
      if (route.page === "chat" && !view.bots.some((b) => b.id === route.botId))
        setRoute(
          view.activeBotId
            ? { page: "chat", botId: view.activeBotId }
            : { page: "characters" },
        );
      if (
        route.page === "characters" &&
        route.botId &&
        !view.bots.some((b) => b.id === route.botId)
      )
        setRoute({ page: "characters" });
    }
  }, [view, drafts, outbox, book, route]);
  const drawer = useRef<HTMLElement>(null),
    menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!sidebar) return;
    const active = document.activeElement;
    const opener =
      active instanceof HTMLElement && active !== document.body
        ? active
        : menuButton.current;
    drawer.current?.querySelector<HTMLElement>(".mobile-close")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setSidebar(false);
    };
    const widen = () => window.innerWidth >= 701 && setSidebar(false);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", widen);
    return () => {
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", widen);
      opener?.focus();
    };
  }, [sidebar]);
  const panel = useRef<HTMLElement>(null),
    opener = useRef<Element | null>(null);
  const open = dialog !== null;
  function show(next: Panel | null) {
    if (next && !open) opener.current = document.activeElement;
    setDialog(next);
    setTouring(false);
    setSidebar(false);
  }
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !drawer.current?.classList.contains("open")
      ) {
        setDialog(null);
        setTouring(false);
      }
    };
    const menu = menuButton.current;
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      const back = opener.current;
      opener.current = null;
      if (back instanceof HTMLElement && back.getClientRects().length)
        back.focus();
      else menu?.focus();
    };
  }, [open]);
  async function select(command: CommandOf<"bot.select">) {
    const result = await runner.app(command);
    if (result.kind === "unknown") {
      setError(result.message);
      setSelectionPending(command);
    } else {
      setSelectionPending(null);
      if (result.kind !== "accepted") {
        setError(result.message);
        if (result.kind === "refused" && result.code === "not_found")
          setRoute({ page: "chat", botId: result.view.activeBotId });
      } else setError("");
    }
  }
  function go(next: Route) {
    setRoute(next);
    show(null);
    if (next.page === "chat" && next.botId && next.botId !== view?.activeBotId)
      void select({ type: "bot.select", requestId: uid(), botId: next.botId });
  }
  const latestGo = useRef(go);
  latestGo.current = go;
  const navigate = useCallback((next: Route) => latestGo.current(next), []);
  /** The same object while the views stay the same, so the chat rows skip each piece of a reply being written. */
  const port = useMemo<Port | null>(
    () =>
      view && run
        ? { view, agents, run, go: navigate, refresh: () => refresh.current() }
        : null,
    [view, agents, run, navigate],
  );
  const slots = useMemo(
    () =>
      port && {
        task: (message: MessageView) => (
          <TaskCard port={port} message={message} />
        ),
        mission: (message: MessageView) => (
          <MissionProposal port={port} message={message} />
        ),
        tools: (message: MessageView) => (
          <ToolCards port={port} message={message} />
        ),
        memory: (message: MessageView) => (
          <MemoryTrace port={port} message={message} />
        ),
      },
    [port],
  );
  const profileName = view?.profile.name ?? null;
  const profilePhoto = profilePhotoUrl(view?.profile.photo ?? null);
  const selectedBot = view?.bots.find(
    (b) =>
      b.id ===
      (route.page === "chat"
        ? route.botId
        : route.page === "characters"
          ? route.botId
          : view.activeBotId),
  );
  const model = selectedBot?.choice.model;
  const modelLabel =
    model &&
    ((!selectedBot.engine &&
      view?.engine.state === "ready" &&
      view.engine.models.find((m) => m.id === model)?.displayName) ||
      model);
  const actionable = useMemo(
    () => (view ? buildNeedsYou(view, agents).actionableCount : 0),
    [view, agents],
  );
  /** The last message text of each Bot's threads, read in one pass over the messages. */
  const lastText = useMemo(() => {
    const last = new Map<string, string>();
    for (const m of view?.messages ?? []) last.set(m.threadBotId, m.text);
    return last;
  }, [view?.messages]);
  const section = dialog ? null : sectionOf(route.page);
  const settingsOpen = dialog === "settings" || dialog === "computer";
  const panelTitle =
    dialog && (touring && dialog === "settings" ? "Bienvenue" : PANEL_TITLES[dialog]);
  const nav: { id: Section; label: string; Icon: LucideIcon }[] = [
    { id: "chat", label: "Conversation", Icon: MessageCircle },
    { id: "inbox", label: "À votre tour", Icon: Bell },
    { id: "missions", label: "Missions", Icon: Sparkles },
    { id: "projects", label: "Projets", Icon: Folder },
    { id: "results", label: "Tous mes résultats", Icon: BookOpen },
    { id: "carnet", label: "Carnet", Icon: Notebook },
    { id: "characters", label: "Bots", Icon: Users },
    { id: "routines", label: "Routines", Icon: CalendarClock },
  ];
  function openPage(id: string) {
    if (id === "chat") openHome();
    else if (id === "inbox") go({ page: "inbox" });
    else if (id === "missions") go({ page: "missions" });
    else if (id === "results") go({ page: "results" });
    else if (id === "projects") go({ page: "projects" });
    else if (id === "routines") go({ page: "routines" });
    else if (id === "characters")
      go({ page: "characters", botId: view?.activeBotId || undefined });
    else go({ page: "carnet" });
  }
  function openHome() {
    const bot = view?.bots.find((b) => b.id === "mino");
    go(
      bot
        ? { page: "chat", botId: bot.id }
        : view?.activeBotId
          ? { page: "chat", botId: view.activeBotId }
          : { page: "characters" },
    );
  }
  function panelBody(shown: Panel) {
    if (shown === "search")
      return (
        port && <SearchPage port={port} state={search} setState={setSearch} />
      );
    if (shown === "attach")
      return (
        <>
          <h1>Joindre au message</h1>
          <div ref={setAttachSlot} />
          <div className="ez-buttons">
            <button className="outline" onClick={() => show(null)}>
              Retour
            </button>
          </div>
        </>
      );
    if (shown === "access")
      return (
        <AccessOverview port={port} go={go} back={() => show("settings")} />
      );
    return (
      <PreferencesModalContent
        dialog={shown}
        view={view}
        port={port}
        offline={Boolean(offline)}
        run={runner.app}
        apply={applyApp}
        theme={theme}
        largeText={largeText}
        selectedBot={selectedBot}
        go={go}
        touring={touring}
        setTouring={setTouring}
        returnToChat={() => {
          show(null);
          if (!view) return;
          if (route.page !== "chat")
            setRoute({ page: "chat", botId: view.activeBotId });
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLElement>('textarea[aria-label="Message"]')
              ?.focus(),
          );
        }}
        openComputer={() => show("computer")}
        openAccess={() => show("access")}
      />
    );
  }
  const shell = (
    <div className="app">
      <aside ref={drawer} className={sidebar ? "sidebar open" : "sidebar"}>
        <a href="/" className="brand">
          <span className="brand-icon">
            e<span>·</span>
          </span>{" "}
          ezrabot<span className="local-label">LOCAL</span>
        </a>
        <button
          className="mobile-close icon"
          aria-label="Fermer le menu"
          onClick={() => setSidebar(false)}
        >
          <X size={20} />
        </button>
        <div className="sidebar-scroll">
          <nav>
            {view && (
              <button
                className={
                  dialog === "search" ? "nav-item selected" : "nav-item"
                }
                aria-current={dialog === "search" ? "page" : undefined}
                onClick={() => show("search")}
              >
                <Search size={18} />
                Recherche
              </button>
            )}
            {nav.map(({ id, label, Icon }) => {
              const selected = section === id;
              return (
                <Fragment key={id}>
                  {id === "carnet" && (
                    <div className="section-label">MON ESPACE</div>
                  )}
                  <button
                    className={selected ? "nav-item selected" : "nav-item"}
                    aria-current={selected ? "page" : undefined}
                    onClick={() => openPage(id)}
                  >
                    <Icon size={18} />
                    {label}
                    {id === "inbox" && actionable > 0 && (
                      <span className="count">{actionable}</span>
                    )}
                  </button>
                </Fragment>
              );
            })}
          </nav>
          <div className="section-label">
            CONVERSATIONS<span>{view?.bots.length ?? "—"}</span>
          </div>
          <div className="threads">
            {view?.bots.map((bot) => (
              <button
                key={bot.id}
                className={
                  route.page === "chat" && route.botId === bot.id
                    ? "thread current"
                    : "thread"
                }
                onClick={() => go({ page: "chat", botId: bot.id })}
              >
                <Mascot shape={bot.shape} color={bot.color} size={34} />
                <span>
                  <strong>{bot.name}</strong>
                  <small>
                    {lastText.get(bot.id) ?? bot.title}
                  </small>
                </span>
                {route.page === "chat" && route.botId === bot.id && (
                  <span className="thread-dot" />
                )}
              </button>
            ))}
          </div>
        </div>
        <div className="sidebar-bottom">
          <button
            className={settingsOpen ? "settings selected" : "settings"}
            aria-current={settingsOpen ? "page" : undefined}
            aria-label={
              profileName ? `Préférences, profil de ${profileName}` : undefined
            }
            onClick={() => show("settings")}
          >
            {profilePhoto ? (
              <img
                className="profile-photo"
                src={profilePhoto}
                alt=""
                width={28}
                height={28}
              />
            ) : (
              <Settings size={17} />
            )}
            {profileName ? (
              <span className="profile-label">
                <strong>{profileName}</strong>
                Préférences
              </span>
            ) : (
              "Préférences"
            )}
          </button>
        </div>
      </aside>
      {sidebar && (
        <button
          className="scrim"
          aria-label="Fermer le menu"
          onClick={() => setSidebar(false)}
        />
      )}
      <main inert={sidebar || undefined}>
        <header>
          <div className="header-left">
            <button
              ref={menuButton}
              className="icon menu"
              aria-label="Ouvrir le menu"
              onClick={() => setSidebar(!sidebar)}
            >
              <Menu size={20} />
            </button>
            {!dialog && selectedBot && route.page === "chat" ? (
              <button
                type="button"
                className="bot-title"
                aria-label={
                  modelLabel
                    ? `Ouvrir les réglages de ${selectedBot.name} (modèle ${modelLabel})`
                    : `Ouvrir les réglages et le modèle de ${selectedBot.name}`
                }
                title={selectedBot.name}
                onClick={() =>
                  go({ page: "characters", botId: selectedBot.id })
                }
              >
                <Mascot
                  shape={selectedBot.shape}
                  color={selectedBot.color}
                  size={30}
                />
                <span>
                  <strong>{selectedBot.name}</strong>
                  {modelLabel && <small>{modelLabel}</small>}
                </span>
              </button>
            ) : (
              <strong>
                {panelTitle ??
                  (route.page === "document"
                  ? "Document"
                  : route.page === "events"
                    ? "Événements de service"
                    : route.page === "governance"
                      ? "Gouvernance"
                      : route.page === "browser"
                        ? "Navigateur des Bots"
                        : nav.find((n) => n.id === section)?.label)}
              </strong>
            )}
          </div>
          <div className="header-right">
            {view && (
              <button
                type="button"
                className="icon"
                aria-label="Rechercher"
                title="Rechercher"
                onClick={() => show("search")}
              >
                <Search size={18} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="icon"
              aria-label="Ouvrir les préférences"
              title="Préférences"
              onClick={() => show("settings")}
            >
              <Settings size={18} aria-hidden="true" />
            </button>
            <div id="ez-desktop-update" />
            <div id="ez-header-slot" hidden={open} />
          </div>
        </header>
        {(error || offline) && (
          <div className="error" role="alert">
            {error || offline}
            {selectionPending && (
              <button
                className="outline"
                onClick={() => void select(selectionPending)}
              >
                Réessayer la sélection
              </button>
            )}
            {error && (
              <button
                className="icon"
                aria-label="Fermer l’erreur"
                onClick={() => setError("")}
              >
                <X size={16} />
              </button>
            )}
          </div>
        )}
        {view?.erasure === "incomplete" && (
          <div className="error" role="status">
            Le nettoyage des copies locales n’est pas terminé.
            <button
              className="outline"
              onClick={async () => {
                const result = await runner.app({
                  type: "storage.purge",
                  requestId: uid(),
                });
                if (result.kind !== "accepted") setError(result.message);
              }}
            >
              Réessayer le nettoyage
            </button>
          </div>
        )}
        {port && <AgentRecovery port={port} />}
        <div className="route-stack">
        <div className="route-view" hidden={open} inert={open}>
        {!port ? (
          <div className="empty">
            <h2>Connexion à votre ordinateur…</h2>
            <p>
              Les échanges ne sont affichés qu’après la réponse du service
              local.
            </p>
          </div>
        ) : route.page === "chat" ? (
          book &&
          slots && (
            <ChatPage
              largeText={largeText.on}
              port={port}
              botId={route.botId}
              focusMessageId={route.messageId}
              source={
                route.source &&
                sourceChoice(port, route.botId, route.source, () =>
                  go({ page: "chat", botId: route.botId }),
                )
              }
              drafts={drafts}
              book={book}
              live={[...live.values()]}
              attach={{
                slot: attachSlot,
                open: () => show("attach"),
                close: () => show(null),
              }}
              browser={(thread) => (
                <BrowserSessionCard
                  unavailableBases={unavailableBrowsers}
                  csrfToken={csrfToken()}
                  thread={thread}
                  works={port.view.works}
                  bots={port.view.bots}
                  signals={browserSignals}
                  onOpen={(sessionId) => go({ page: "browser", sessionId })}
                />
              )}
              slots={slots}
            />
          )
        ) : (
          <div className="app-page">
            <PageBoundary resetKey={route.page}>
              <Suspense fallback={loading}>
              {route.page === "document" ? (
                <DocumentPanel
                  key={`${port.view.spaceId}:${route.workId}`}
                  port={port}
                  workId={route.workId}
                  drafts={drafts}
                  versionId={route.versionId}
                />
              ) : route.page === "results" ? (
                <ResultsPage port={port} unavailable={Boolean(offline)} />
              ) : route.page === "inbox" ? (
                <NeedsYouPage port={port} unavailable={Boolean(offline)} />
              ) : route.page === "routines" ? (
                <RoutinesPage port={port} routineId={route.routineId} />
              ) : route.page === "events" ? (
                <EventsPage port={port} subscriptionId={route.subscriptionId} />
              ) : route.page === "governance" ? (
                <GovernancePage
                  key={route.tab ?? "rules"}
                  port={port}
                  tab={route.tab}
                />
              ) : route.page === "browser" ? (
                <BrowserSessionPanel
                  key={route.sessionId}
                  csrfToken={csrfToken()}
                  watch={route.sessionId}
                />
              ) : route.page === "projects" ? (
                <ProjectsPage port={port} />
              ) : route.page === "missions" ? (
                route.missionId ? (
                  <MissionPanel port={port} missionId={route.missionId} />
                ) : (
                  <MissionList port={port} />
                )
              ) : route.page === "characters" ? (
                <CharactersPage
                  port={port}
                  botId={route.botId}
                  showPageError={setError}
                />
              ) : (
                <CarnetPage port={port} />
              )}
            </Suspense>
            </PageBoundary>
          </div>
        )}
        </div>
        {dialog && (
          <div className="app-page" key={dialog}>
            <section
              ref={panel}
              className="modal modal-page"
              role="dialog"
              aria-label={
                dialog === "search" || dialog === "attach"
                  ? PANEL_TITLES[dialog]
                  : "Préférences et connexion"
              }
            >
              <button
                className="modal-close icon"
                aria-label="Fermer"
                onClick={() => show(null)}
              >
                <X size={20} />
              </button>
              <PageBoundary resetKey={dialog}>
                <Suspense fallback={loading}>
                  <PanelFocus panel={panel} />
                  {panelBody(dialog)}
                </Suspense>
              </PageBoundary>
            </section>
          </div>
        )}
        </div>
        <nav className="tab-bar" aria-label="Onglets">
          {PHONE_TABS.map(({ id, label, short, Icon }) => {
            const selected = section === id;
            const waiting = id === "inbox" ? actionable : 0;
            return (
              <button
                key={id}
                type="button"
                className={selected ? "selected" : undefined}
                aria-current={selected ? "page" : undefined}
                aria-label={
                  waiting
                    ? `${tabName(short, label)}, ${waiting} en attente`
                    : tabName(short, label)
                }
                title={label}
                onClick={() => openPage(id)}
              >
                <Icon size={18} aria-hidden="true" />
                <span className="tab-label" aria-hidden="true">
                  {short}
                </span>
                {waiting > 0 && (
                  <span className="tab-count" aria-hidden="true">
                    {waiting}
                  </span>
                )}
              </button>
            );
          })}
          <button
            type="button"
            aria-label="Plus, toutes les pages"
            aria-expanded={sidebar}
            title="Toutes les pages"
            onClick={() => setSidebar(true)}
          >
            <Menu size={18} aria-hidden="true" />
            <span className="tab-label" aria-hidden="true">
              Plus
            </span>
          </button>
        </nav>
      </main>
    </div>
  );
  return <AgentOutboxProvider value={outbox}>{shell}</AgentOutboxProvider>;
}
initTheme();
initLargeText();
createRoot(document.getElementById("root")!).render(<App />);
