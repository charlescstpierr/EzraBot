import { fold, type Hit } from "../../server/web/search";
import type { AppView } from "../../server/src/protocol";
import type { Route } from "../port";

/** One line of the search results: what it is, the matching text, and where it leads. */
export type Result = {
  key: string;
  label: string;
  snippet: Hit["snippet"];
  route: Route;
  passage?: true;
};

function home(view: AppView): Route {
  if (view.bots.some((bot) => bot.id === "mino"))
    return { page: "chat", botId: "mino" };
  return view.activeBotId
    ? { page: "chat", botId: view.activeBotId }
    : { page: "characters" };
}

/** The side menu in its order, then the Bots' browser, with the page each one opens. tests/search-parcours.spec.ts checks every menu entry is here. */
const PLACES: { label: string; route: (view: AppView) => Route }[] = [
  { label: "Conversation", route: home },
  { label: "À votre tour", route: () => ({ page: "inbox" }) },
  { label: "Missions", route: () => ({ page: "missions" }) },
  { label: "Projets", route: () => ({ page: "projects" }) },
  { label: "Tous mes résultats", route: () => ({ page: "results" }) },
  { label: "Carnet", route: () => ({ page: "carnet" }) },
  {
    label: "Bots",
    route: (view) => ({
      page: "characters",
      botId: view.activeBotId || undefined,
    }),
  },
  { label: "Routines", route: () => ({ page: "routines" }) },
  { label: "Navigateur des Bots", route: () => ({ page: "browser" }) },
];

/** The text with the first term marked, or null when a term is missing. Terms are folded like the text. */
function snippet(text: string, terms: string[]): Hit["snippet"] | null {
  const folded = fold(text);
  if (!terms.every((term) => folded.includes(term))) return null;
  const first = terms[0];
  const at = folded.indexOf(first);
  return {
    before: text.slice(0, at),
    match: text.slice(at, at + first.length),
    after: text.slice(at + first.length),
  };
}

/** The Bots, by name or role, then the places, whose text holds every term of the query. An empty query lists the places. */
export function findPlaces(view: AppView, query: string): Result[] {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length)
    return PLACES.map((entry) => ({
      key: `page:${entry.label}`,
      label: "",
      snippet: { before: "", match: "", after: entry.label },
      route: entry.route(view),
    }));
  const results: Result[] = [];
  for (const bot of view.bots) {
    const text = bot.title ? `${bot.name} · ${bot.title}` : bot.name;
    const found = snippet(text, terms);
    if (found)
      results.push({
        key: `bot:${bot.id}`,
        label: "Bot",
        snippet: found,
        route: { page: "chat", botId: bot.id },
      });
  }
  for (const entry of PLACES) {
    const found = snippet(entry.label, terms);
    if (found)
      results.push({
        key: `page:${entry.label}`,
        label: "Rubrique",
        snippet: found,
        route: entry.route(view),
      });
  }
  return results;
}
