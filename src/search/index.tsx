import { useMemo, useRef } from "react";
import {
  Bell,
  BookOpen,
  CalendarClock,
  ChevronRight,
  FileText,
  Folder,
  Globe,
  MessageCircle,
  Notebook,
  Search,
  Shield,
  Sparkles,
  Users,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { searchThread, type Hit } from "../../server/web/search";
import type { Port } from "../port";
import { findPlaces, type Result } from "./places";
import "../ui/item.css";
import "./style.css";

const ICONS: Record<Result["route"]["page"], LucideIcon> = {
  chat: MessageCircle,
  inbox: Bell,
  missions: Sparkles,
  projects: Folder,
  results: BookOpen,
  carnet: Notebook,
  characters: Users,
  routines: CalendarClock,
  events: Zap,
  governance: Shield,
  browser: Globe,
  document: FileText,
};

function ResultText({ hit }: { hit: Result }) {
  const found = (
    <>
      {hit.snippet.before}
      {hit.snippet.match && <mark>{hit.snippet.match}</mark>}
      {hit.snippet.after}
    </>
  );
  return hit.passage ? (
    <span className="ez-item-text">
      <strong>{hit.label}</strong>
      <small>{found}</small>
    </span>
  ) : (
    <span className="ez-item-text">
      <strong>{found}</strong>
      {hit.label && <small>{hit.label}</small>}
    </span>
  );
}

export type SearchState = { query: string; position: number };

export function SearchPage({
  port,
  homeBotId,
  state,
  setState,
}: {
  port: Port;
  /** The Bot « Fil » opens, as in the menu. */
  homeBotId: string | undefined;
  state: SearchState;
  setState: (next: SearchState) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const { query, position } = state;
  const searching = Boolean(query.trim());
  const hits = useMemo(
    () => [
      ...findPlaces(port.view, homeBotId, query),
      ...searchThread(port.view, query, Number.MAX_SAFE_INTEGER).map((hit) =>
        passage(hit, port.view.bots),
      ),
    ],
    [port.view, homeBotId, query],
  );
  const index = hits.length ? Math.min(position, hits.length - 1) : 0;
  function open(at: number) {
    setState({ query, position: at });
    port.go(hits[at].route);
  }
  function move(delta: number) {
    if (hits.length) open((index + delta + hits.length) % hits.length);
  }
  return (
    <div className="ez-search">
      <h1>Rechercher</h1>
      <label className="ez-search-field">
        <span aria-hidden="true">
          <Search size={18} />
        </span>
        <input
          ref={field}
          aria-label="Rechercher"
          placeholder="Bot, rubrique ou message…"
          value={query}
          onChange={(e) => setState({ query: e.target.value, position: 0 })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits.length) {
              e.preventDefault();
              if (e.shiftKey) move(-1);
              else open(index);
            } else if (e.key === "Escape" && query) {
              e.preventDefault();
              setState({ query: "", position: 0 });
            }
          }}
        />
      </label>
      {searching && (
        <div className="ez-search-navigation">
          <span role="status">
            {hits.length ? `${index + 1} / ${hits.length}` : "Aucun résultat"}
          </span>
          <button
            aria-label="Résultat précédent"
            disabled={!hits.length}
            onClick={() => move(-1)}
          >
            ↑
          </button>
          <button
            aria-label="Résultat suivant"
            disabled={!hits.length}
            onClick={() => move(1)}
          >
            ↓
          </button>
          <button
            aria-label="Effacer la recherche"
            onClick={() => {
              setState({ query: "", position: 0 });
              field.current?.focus();
            }}
          >
            ×
          </button>
        </div>
      )}
      <div className="ez-search-results" aria-label="Résultats de recherche">
        {hits.map((hit, i) => {
          const Icon = ICONS[hit.route.page];
          return (
            <button
              key={hit.key}
              className={
                searching && i === index
                  ? "ez-item ez-search-current"
                  : "ez-item"
              }
              onClick={() => open(i)}
            >
              <Icon size={18} aria-hidden="true" />
              <ResultText hit={hit} />
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          );
        })}
        {!hits.length && <p>Aucun Bot, rubrique ni passage ne correspond.</p>}
      </div>
    </div>
  );
}

function passage(hit: Hit, bots: Port["view"]["bots"]): Result {
  const name =
    bots.find((b) => b.id === hit.threadBotId)?.name ?? "Bot supprimé";
  const { target } = hit;
  return target.kind === "message"
    ? {
        passage: true,
        key: target.messageId,
        label: `${name} · ${target.role === "user" ? "Votre message" : "Réponse"}`,
        snippet: hit.snippet,
        route: {
          page: "chat",
          botId: hit.threadBotId,
          messageId: target.messageId,
        },
      }
    : {
        passage: true,
        key: target.versionId,
        label: `${name} · Document · v${target.n}`,
        snippet: hit.snippet,
        route: {
          page: "document",
          workId: target.workId,
          versionId: target.versionId,
        },
      };
}
