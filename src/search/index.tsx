import { useMemo, useRef, useState } from "react";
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

/** The menu icon of the page a result opens, as in the side menu and the 15 December prototype. */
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

/** A place is named by its matching text; a passage by where it was said, its text below. */
function ResultText({ hit }: { hit: Result }) {
  const found = (
    <>
      {hit.snippet.before}
      <mark>{hit.snippet.match}</mark>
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
      <small>{hit.label}</small>
    </span>
  );
}

export function SearchBox({ port }: { port: Port }) {
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState(0);
  const [open, setOpen] = useState(false);
  const hits = useMemo(
    () => [
      ...findPlaces(port.view, query),
      ...searchThread(port.view, query, Number.MAX_SAFE_INTEGER).map((hit) =>
        passage(hit, port.view.bots),
      ),
    ],
    [port.view, query],
  );
  const index = hits.length ? Math.min(position, hits.length - 1) : 0;
  function go(hit: Result) {
    port.go(hit.route);
  }
  function move(delta: number) {
    if (!hits.length) return;
    const next = (index + delta + hits.length) % hits.length;
    setPosition(next);
    go(hits[next]);
  }
  return (
    <div
      className="ez-search"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open && query.trim()) {
          e.preventDefault();
          field.current?.focus();
          setOpen(false);
        }
      }}
    >
      <label className="ez-search-field">
        <span aria-hidden="true">
          <Search size={18} />
        </span>
        <input
          ref={field}
          aria-label="Rechercher"
          placeholder="Recherche"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setPosition(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits.length) {
              e.preventDefault();
              if (e.shiftKey) move(-1);
              else if (open) {
                go(hits[index]);
                setOpen(false);
              } else move(1);
            }
          }}
        />
      </label>
      {query.trim() && (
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
              setQuery("");
              setOpen(false);
            }}
          >
            ×
          </button>
          <button
            aria-label="Afficher les résultats"
            onClick={() => setOpen(!open)}
          >
            …
          </button>
        </div>
      )}
      {open && query.trim() && (
        <div className="ez-search-results" aria-label="Résultats de recherche">
          <div className="ez-search-heading">
            Bots, rubriques et passages
            <button
              aria-label="Fermer les résultats"
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>
          {hits.map((hit, i) => {
            const Icon = ICONS[hit.route.page];
            return (
              <button
                key={hit.key}
                className={
                  i === index ? "ez-item ez-search-current" : "ez-item"
                }
                onClick={() => {
                  setPosition(i);
                  go(hit);
                  setOpen(false);
                }}
              >
                <Icon size={18} aria-hidden="true" />
                <ResultText hit={hit} />
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            );
          })}
          {!hits.length && <p>Aucun Bot, rubrique ni passage ne correspond.</p>}
        </div>
      )}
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
