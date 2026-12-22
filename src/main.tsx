import {
  Component,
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
import "./navigation.css";
import {
  MessageCircle,
  Folder,
  BookOpen,
  Settings,
  Menu,
  Notebook,
  X,
  Sparkles,
  CalendarClock,
  Bell,
  Search,
  SquarePen,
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
import { useBotSelection, type SelectionOutcome } from "./bot-selection";
import {
  AgentOutboxProvider,
  AgentRecovery,
  OUTBOX_KEY,
  commandOwners,
  openAgentOutbox,
} from "./agent-outbox";
import { Mascot } from "./Mascot";
import { ChatPage } from "./chat";
import { storageRead, storageWrite } from "./chat/pending";
import { forgetStaged } from "./chat/staged";
import { openSendBook } from "./chat/send-book";
import { DesktopGestureLocks } from "./chat/desktop-gestures";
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
const BotPagePanel = secondaryPage("BotPagePanel");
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
/** The page of a Bot, beside its thread on a PC and over it on a phone. */
function BotPageSlot({
  port,
  route,
}: {
  port: Port | null;
  route?: Extract<Route, { page: "characters" }>;
}) {
  if (!port || !route?.botId) return null;
  return (
    <PageBoundary resetKey={route.botId}>
      <Suspense fallback={null}>
        <BotPagePanel
          port={port}
          botId={route.botId}
          settings={route.settings}
          segment={route.segment}
        />
      </Suspense>
    </PageBoundary>
  );
}
/** The thread on screen: the chat itself, or the thread beside the page of its Bot, so that thread stays on screen. */
function chatRouteOf(route: Route): Extract<Route, { page: "chat" }> | null {
  if (route.page === "chat") return route;
  if (route.page === "characters" && route.botId)
    return { page: "chat", botId: route.botId };
  return null;
}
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
type MenuPage = { id: Section; label: string; Icon: LucideIcon };
/** The five tabs, as in Muse: the phone's floating pill, and the first entries of the menu. */
const TABS: readonly MenuPage[] = [
  { id: "chat", label: "Fil", Icon: MessageCircle },
  { id: "inbox", label: "À votre tour", Icon: Bell },
  { id: "missions", label: "Missions", Icon: Sparkles },
  { id: "carnet", label: "Carnet", Icon: Notebook },
  { id: "results", label: "Résultats", Icon: BookOpen },
];
/** The menu's pages after the tabs. */
const MENU_PAGES: readonly MenuPage[] = [
  ...TABS,
  { id: "projects", label: "Projets", Icon: Folder },
  { id: "routines", label: "Routines", Icon: CalendarClock },
];
/** The name of each page in the header. */
const PAGE_TITLES: Record<Section, string> = {
  chat: "Conversation",
  inbox: "À votre tour",
  missions: "Missions",
  projects: "Projets",
  results: "Tous mes résultats",
  carnet: "Carnet",
  characters: "Bots",
  routines: "Routines",
};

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
    [error, setError] = useState<
      string | { requestId: string; message: string }
    >(""),
    [sidebar, setSidebar] = useState(false),
    [dialog, setDialog] = useState<Panel | null>(null),
    [touring, setTouring] = useState(false),
    [search, setSearch] = useState<SearchState>({ query: "", position: 0 }),
    [attachSlot, setAttachSlot] = useState<HTMLElement | null>(null),
    [route, setRoute] = useState<Route>({ page: "chat", botId: "" }),
    /** Counts the threads opened from the menu: each one mounts the chat again on the thread it wrote. */
    [threadPick, setThreadPick] = useState(0),
    /** A thread being created by `newThread`: its buttons wait, so a double click makes one thread. */
    [creatingThread, setCreatingThread] = useState(false),
    [chatThread, setChatThread] = useState<{
      botId: string;
      threadId: string;
    } | null>(null);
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
      async app(command, options) {
        const live = announcements.current;
        const before = shownApp.current;
        const startStream = live.streamId;
        live.waiting++;
        try {
          const result = await inner.app(command, options);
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
  const selection = useBotSelection(view, runner, selectionSettled);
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
    const notifyBrowser = () => {
      browserState.unavailable?.clear();
      for (const listener of browserState.listeners) listener();
    };
    const closeLive = openLive({
      hello(rev, partials) {
        live.streamId++;
        live.echo = null;
        live.held = null;
        const reconnected = seenHello;
        seenHello = true;
        setLive(new Map(partials.map((p) => [p.workId, p])));
        streaming = true;
        browserState.connected = true;
        notifyBrowser();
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
      browser: notifyBrowser,
      down() {
        live.streamId++;
        live.echo = null;
        live.held = null;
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
    selection.resetForSpace();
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
      // The opener may sit in the closed phone menu, laid out but hidden: then ☰ takes the focus.
      if (back instanceof HTMLElement) back.focus();
      if (document.activeElement !== back) menu?.focus();
    };
  }, [open]);
  function selectionSettled(
    { botId, requestId }: CommandOf<"bot.select">,
    outcome: SelectionOutcome,
  ) {
    if (outcome.kind === "already-active" || outcome.kind === "accepted") {
      setError("");
      return;
    }
    setError(
      outcome.kind === "unknown"
        ? { requestId, message: outcome.message }
        : outcome.message,
    );
    if (outcome.kind === "refused" && outcome.code === "not_found")
      setRoute((shown) =>
        shown.page === "chat" && shown.botId === botId
          ? { page: "chat", botId: outcome.view.activeBotId }
          : shown,
      );
  }
  function go(next: Route) {
    setRoute(next);
    show(null);
    if (
      next.page === "chat" &&
      next.botId &&
      next.botId !== selection.displayedBotId
    )
      void selection.select({
        type: "bot.select",
        requestId: uid(),
        botId: next.botId,
      });
  }
  function pickBotOrRetry(botId: string) {
    go({ page: "chat", botId });
    if (botId === selection.retryCommand?.botId)
      void selection.select(selection.retryCommand);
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
          ? (route.botId ?? selection.displayedBotId)
          : selection.displayedBotId),
  );
  const actionable = useMemo(
    () => (view ? buildNeedsYou(view, agents).actionableCount : 0),
    [view, agents],
  );
  const section = dialog ? null : sectionOf(route.page);
  const chatRoute = chatRouteOf(route);
  // Over a thread, or the page of its Bot beside it, the Bot shows once: as the mascot that floats at the top of
  // the thread (src/chat/header.tsx). The bar then has no title.
  const onThread = !dialog && Boolean(selectedBot) && chatRoute !== null;
  const settingsOpen = dialog === "settings" || dialog === "computer";
  const settingsName = profileName
    ? `Préférences, profil de ${profileName}`
    : "Préférences";
  const panelTitle =
    dialog && (touring && dialog === "settings" ? "Bienvenue" : PANEL_TITLES[dialog]);
  const menuBot = view?.bots.find(
    (b) => b.id === (chatRoute ? chatRoute.botId : selection.displayedBotId),
  );
  const threadKey = (botId: string) =>
    view ? `mimobot:${view.spaceId}:${botId}:thread` : null;
  // From the route itself, not from `chatRoute`: the compiler keeps `showThread` memoized on a string.
  const chatBotId =
    (route.page === "chat" || route.page === "characters") && route.botId
      ? route.botId
      : null;
  /** The thread the chat shows: as it last reported, else as stored for its next opening. */
  function threadShown(botId: string) {
    if (chatThread?.botId === botId) return chatThread.threadId;
    return storageRead(threadKey(botId) ?? "") ?? botId;
  }
  const shownThread = chatBotId && threadShown(chatBotId);
  const showThread = useCallback(
    (threadId: string) => {
      if (chatBotId) setChatThread({ botId: chatBotId, threadId });
    },
    [chatBotId],
  );
  const sideThreads =
    menuBot?.threads.filter((t) => !t.isDefault && t.archivedAt === null) ?? [];
  function selectThread(botId: string, threadId: string) {
    const key = threadKey(botId);
    if (!key) return false;
    storageWrite(key, threadId === botId ? null : threadId);
    setThreadPick((n) => n + 1);
    return true;
  }
  function openThread(botId: string, threadId: string) {
    if (selectThread(botId, threadId)) go({ page: "chat", botId });
  }
  const threadLock = useRef(false);
  async function newThread(botId: string) {
    if (threadLock.current) return;
    threadLock.current = true;
    setCreatingThread(true);
    const outcome = await runner
      .app({ type: "thread.create", requestId: uid(), botId })
      .finally(() => {
        threadLock.current = false;
        setCreatingThread(false);
      });
    if (outcome.kind !== "accepted") {
      setError(outcome.message);
      return;
    }
    setError("");
    if (outcome.result.kind === "thread")
      openThread(botId, outcome.result.threadId);
  }
  function talk(botId: string) {
    const shown = view?.bots
      .find((b) => b.id === botId)
      ?.threads.find((t) => t.id === threadShown(botId));
    if (shown?.room) selectThread(botId, botId);
    go({ page: "chat", botId, dictate: true });
  }
  function openPage(id: string) {
    if (id === "chat") openHome();
    else if (id === "inbox") go({ page: "inbox" });
    else if (id === "missions") go({ page: "missions" });
    else if (id === "results") go({ page: "results" });
    else if (id === "projects") go({ page: "projects" });
    else if (id === "routines") go({ page: "routines" });
    else if (id === "characters") go({ page: "characters" });
    else go({ page: "carnet" });
  }
  function openHome() {
    const bot = menuBot ?? view?.bots.find((b) => b.id === "mino");
    go(bot ? { page: "chat", botId: bot.id } : { page: "characters" });
  }
  function panelBody(shown: Panel) {
    if (shown === "search")
      return (
        port && (
          <SearchPage
            port={port}
            homeBotId={selection.displayedBotId}
            state={search}
            setState={setSearch}
          />
        )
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
            setRoute({
              page: "chat",
              botId: selection.displayedBotId ?? view.activeBotId,
            });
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
  const retrySelection =
    typeof error !== "string" &&
    selection.retryCommand?.requestId === error.requestId
      ? selection.retryCommand
      : null;
  const errorMessage =
    typeof error === "string" ? error : retrySelection && error.message;
  const shell = (
    <div className="app">
      <aside
        ref={drawer}
        className={sidebar ? "sidebar open" : "sidebar"}
        aria-label="Menu"
      >
        <button
          className="mobile-close icon"
          aria-label="Fermer le menu"
          onClick={() => setSidebar(false)}
        >
          <X size={20} />
        </button>
        {menuBot && (
          <button
            className="menu-bot"
            aria-label={`Page de ${menuBot.name}`}
            onClick={() => go({ page: "characters", botId: menuBot.id })}
          >
            <Mascot shape={menuBot.shape} color={menuBot.color} size={34} />
            <strong>{menuBot.name}</strong>
          </button>
        )}
        <div className="sidebar-scroll">
          {view && (
            <>
              <button
                className={
                  section === "characters"
                    ? "menu-label selected"
                    : "menu-label"
                }
                aria-current={section === "characters" ? "page" : undefined}
                onClick={() => openPage("characters")}
              >
                Bots
              </button>
              <div className="threads bot-row">
                {view.bots.map((bot) => {
                  const current = bot.id === menuBot?.id;
                  return (
                    <button
                      key={bot.id}
                      className={current ? "current" : undefined}
                      aria-current={current ? "true" : undefined}
                      onClick={() => pickBotOrRetry(bot.id)}
                    >
                      <Mascot shape={bot.shape} color={bot.color} size={34} />
                      <span>{bot.name}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
          <nav className="menu-pages" aria-label="Pages">
            {MENU_PAGES.map(({ id, label, Icon }) => {
              const selected = section === id;
              return (
                <button
                  key={id}
                  className={selected ? "nav-item selected" : "nav-item"}
                  aria-current={selected ? "page" : undefined}
                  onClick={() => openPage(id)}
                >
                  <Icon size={20} aria-hidden="true" />
                  <span>{label}</span>
                  {id === "inbox" && actionable > 0 && (
                    <span className="count">{actionable}</span>
                  )}
                </button>
              );
            })}
          </nav>
          {menuBot && sideThreads.length > 0 && (
            <>
              <div className="menu-rule" />
              <div className="menu-label" id="menu-threads">
                Fils secondaires
              </div>
              <div role="group" aria-labelledby="menu-threads">
                {[{ id: menuBot.id, title: "Fil principal" }, ...sideThreads].map(
                  (thread) => {
                    const current = !dialog && shownThread === thread.id;
                    return (
                      <button
                        key={thread.id}
                        className={current ? "nav-item selected" : "nav-item"}
                        aria-current={current ? "page" : undefined}
                        onClick={() => openThread(menuBot.id, thread.id)}
                      >
                        <span>{thread.title}</span>
                      </button>
                    );
                  },
                )}
              </div>
            </>
          )}
        </div>
        <div className="menu-foot">
          <button
            className={settingsOpen ? "menu-round selected" : "menu-round"}
            aria-current={settingsOpen ? "page" : undefined}
            aria-label={settingsName}
            title={settingsName}
            onClick={() => show("settings")}
          >
            {profilePhoto ? (
              <img
                className="profile-photo"
                src={profilePhoto}
                alt=""
                width={30}
                height={30}
              />
            ) : (
              <Settings size={20} aria-hidden="true" />
            )}
          </button>
          {view && (
            <button
              className={
                dialog === "search" ? "menu-search selected" : "menu-search"
              }
              aria-current={dialog === "search" ? "page" : undefined}
              onClick={() => show("search")}
            >
              <Search size={18} aria-hidden="true" />
              Rechercher
            </button>
          )}
          <button
            className="menu-round"
            aria-label="Créer un fil"
            title="Créer un fil"
            disabled={!menuBot || creatingThread}
            onClick={() => menuBot && void newThread(menuBot.id)}
          >
            <SquarePen size={20} aria-hidden="true" />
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
      <main inert={sidebar || undefined} aria-hidden={sidebar || undefined}>
        <header className={onThread ? "on-thread" : undefined}>
          <div className="header-left">
            <button
              ref={menuButton}
              className="icon menu"
              aria-label="Ouvrir le menu"
              aria-expanded={sidebar}
              onClick={() => setSidebar(!sidebar)}
            >
              <Menu size={20} />
            </button>
            {onThread ? null : (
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
                        : section && PAGE_TITLES[section])}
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
        {(errorMessage || offline) && (
          <div className="error" role="alert">
            {errorMessage || offline}
            {retrySelection && (
              <button
                className="outline"
                onClick={() => void selection.select(retrySelection)}
              >
                Réessayer la sélection
              </button>
            )}
            {errorMessage && (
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
        ) : chatRoute ? (
          book &&
          slots && (
            <ChatPage
              key={threadPick}
              onThread={showThread}
              largeText={largeText.on}
              port={port}
              botId={chatRoute.botId}
              focusMessageId={chatRoute.messageId}
              dictate={chatRoute.dictate === true}
              onDictate={() =>
                setRoute((shown) => {
                  if (shown.page !== "chat" || !shown.dictate) return shown;
                  const { dictate, ...rest } = shown;
                  return rest;
                })
              }
              overlayOpen={open && dialog !== "attach"}
              source={
                chatRoute.source &&
                sourceChoice(port, chatRoute.botId, chatRoute.source, () =>
                  go({ page: "chat", botId: chatRoute.botId }),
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
                <>
                  <BrowserSessionCard
                    unavailableBases={unavailableBrowsers}
                    csrfToken={csrfToken()}
                    thread={thread}
                    works={port.view.works}
                    bots={port.view.bots}
                    signals={browserSignals}
                    onOpen={(sessionId) => go({ page: "browser", sessionId })}
                  />
                  <DesktopGestureLocks
                    key={`${thread.botId}:${thread.threadId}`}
                    thread={thread}
                    works={port.view.works}
                    rev={port.view.rev}
                  />
                </>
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
                  key={route.create ? "create" : "list"}
                  port={port}
                  showPageError={setError}
                  create={route.create}
                  newThread={(botId) => void newThread(botId)}
                  creatingThread={creatingThread}
                  talk={talk}
                />
              ) : (
                <CarnetPage port={port} />
              )}
            </Suspense>
            </PageBoundary>
          </div>
        )}
        </div>
        {/* Under a dialog the page stays mounted, as the other pages do: a draft in its editor survives the search. */}
        <div className="ez-botpage-slot" hidden={open} inert={open}>
          <BotPageSlot
            port={port}
            route={route.page === "characters" ? route : undefined}
          />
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
          {TABS.map(({ id, label, Icon }) => {
            const selected = section === id;
            const waiting = id === "inbox" ? actionable : 0;
            return (
              <button
                key={id}
                type="button"
                className={selected ? "selected" : undefined}
                aria-current={selected ? "page" : undefined}
                aria-label={waiting ? `${label}, ${waiting} en attente` : label}
                title={label}
                onClick={() => openPage(id)}
              >
                <Icon size={22} aria-hidden="true" />
                {waiting > 0 && <span className="tab-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </nav>
      </main>
    </div>
  );
  return <AgentOutboxProvider value={outbox}>{shell}</AgentOutboxProvider>;
}
initTheme();
initLargeText();
createRoot(document.getElementById("root")!).render(<App />);
