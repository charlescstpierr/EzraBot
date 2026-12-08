import type { BotView } from "../../server/src/protocol";
import type { PcView } from "../../server/src/tools-protocol";
import {
  CHARACTER_TEMPLATES,
  type CharacterTemplate,
} from "../characters/templates";

export type StarterSuggestion = {
  id: string;
  title: string;
  hint: string;
  prompt: string;
};

const CLARIFY: StarterSuggestion = {
  id: "clarify",
  title: "Mettre mes idées au clair",
  hint: "Structurer une idée encore floue",
  prompt: "Peux-tu m’aider à structurer mes idées ?",
};
const RESEARCH: StarterSuggestion = {
  id: "research",
  title: "Faire une recherche sourcée",
  hint: "Une synthèse avec ses sources",
  prompt:
    "Fais une recherche sur ce sujet et donne-moi une synthèse structurée avec tes sources : ",
};
const DOCUMENT: StarterSuggestion = {
  id: "document",
  title: "Préparer un document structuré",
  hint: "Un brouillon versionné à relire",
  prompt:
    "Prépare un document structuré que je pourrai relire et modifier. Le sujet : ",
};
const SERVICES: StarterSuggestion = {
  id: "services",
  title: "Consulter un service connecté",
  hint: "Lecture seule, rien ne change sans votre accord",
  prompt:
    "Consulte mes services connectés et trie ce qui demande mon attention. Ne modifie rien sans mon accord.",
};
const PROJECT: StarterSuggestion = {
  id: "project",
  title: "Avancer sur un projet",
  hint: "Objectif et prochaines étapes",
  prompt:
    "J’aimerais avancer sur un projet. Aide-moi à préciser mon objectif et les prochaines étapes.",
};

/** Long enough to recognize a template's instructions after the person edited their end. */
const INSTRUCTIONS_PREFIX = 60;

function templateOf(bot: BotView): CharacterTemplate | undefined {
  return CHARACTER_TEMPLATES.find(
    (template) =>
      bot.title === template.title ||
      bot.name === template.name ||
      bot.instructions.startsWith(
        template.instructions.slice(0, INSTRUCTIONS_PREFIX),
      ),
  );
}

/** The first messages offered in an empty conversation: the template's examples, or what this bot can do. */
export function buildStarterSuggestions(
  bot: BotView,
  view: PcView,
): StarterSuggestion[] {
  const template = templateOf(bot);
  if (template)
    return [
      ...template.examples.map((prompt, n) => ({
        id: `${template.id}-${n + 1}`,
        title: prompt,
        hint: template.category,
        prompt,
      })),
      CLARIFY,
    ];
  const connected =
    view.tools.status.state === "ready" &&
    (view.tools.grants[bot.id]?.length ?? 0) > 0;
  return [CLARIFY, RESEARCH, DOCUMENT, connected ? SERVICES : PROJECT];
}
