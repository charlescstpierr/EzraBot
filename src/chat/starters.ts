import type { BotView, ReadsView } from "../../server/src/protocol";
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
const SYNTHESIS: StarterSuggestion = {
  id: "synthesis",
  title: "Résumer un fichier ou des notes",
  hint: "Coller un texte ou joindre un document",
  prompt:
    "Résume l’essentiel de ce texte ou de ce fichier et liste les points d’action : ",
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
  const instructions = bot.instructions.trim();
  const byInstructions = CHARACTER_TEMPLATES.find((template) =>
    instructions.startsWith(
      template.instructions.slice(0, INSTRUCTIONS_PREFIX),
    ),
  );
  if (byInstructions) return byInstructions;
  return CHARACTER_TEMPLATES.find((template) => {
    const matches =
      Number(bot.name === template.name) +
      Number(bot.title === template.title) +
      Number(bot.shape === template.shape);
    return bot.title === template.title && matches >= 2;
  });
}

function hasActiveServiceGrant(botId: string, view: PcView): boolean {
  if (view.tools.status.state !== "ready") return false;
  const grants = view.tools.grants[botId] ?? [];
  if (!grants.length) return false;
  const activeAccounts = new Set(
    (view.tools.accounts ?? [])
      .filter((account) => account.status === "ACTIVE")
      .map((account) => account.id),
  );
  return grants.some((grant) => activeAccounts.has(grant.accountId));
}

/** The first messages offered in an empty conversation: the template's examples, or what this bot can do. */
export function buildStarterSuggestions(
  bot: BotView,
  view: PcView,
  reads?: ReadsView | null,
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
  const connected = hasActiveServiceGrant(bot.id, view);
  return [
    CLARIFY,
    reads?.webSearch ? RESEARCH : SYNTHESIS,
    DOCUMENT,
    connected ? SERVICES : PROJECT,
  ];
}
