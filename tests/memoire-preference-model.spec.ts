import { expect, test } from "@playwright/test";
import type { MemoryCommand } from "../server/src/memory-protocol";
import type { Command } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import type { Sendable } from "../src/chat/pending";
import { preferenceIn } from "../src/memory/preference";
import {
  choose,
  confirm,
  decline,
  proposalOf,
  proposeFrom,
  replaceable,
  type Proposal,
} from "../src/memory/proposals";
import type { MemoryOutcome, Port } from "../src/port";

test.describe("détection d’une préférence explicite", () => {
  test("retient chaque préférence explicite", () => {
    for (const [typed, kept] of [
      [
        "Non, je préfère les réponses courtes",
        "Je préfère les réponses courtes",
      ],
      [
        "Pour les comparaisons, présente un tableau",
        "Pour les comparaisons, présente un tableau",
      ],
      [
        "Arrête de me faire des réponses aussi longues. Je préfère des réponses courtes avec des tableaux.",
        "Arrête de me faire des réponses aussi longues. Je préfère des réponses courtes avec des tableaux.",
      ],
      [
        "Réponds-moi toujours en français.",
        "Réponds-moi toujours en français.",
      ],
      [
        "À partir de maintenant, réponds en français.",
        "À partir de maintenant, réponds en français.",
      ],
      ["N’utilise plus de jargon.", "N’utilise plus de jargon."],
      [
        "Merci. Dorénavant, mets un résumé en tête de tes réponses.",
        "Dorénavant, mets un résumé en tête de tes réponses.",
      ],
    ])
      expect(preferenceIn(typed), typed).toBe(kept);
  });

  test("ne propose rien pour une demande ponctuelle, citée, conditionnelle ou sensible", () => {
    for (const typed of [
      "Je préfère les réponses « longues ».",
      "Je préfère une liste pour l’instant.",
      "Je préfère les tableaux. Sauf pour les recettes.",
      "Pour les comparaisons, présente un tableau. Seulement en semaine.",
      "Désormais, réponds en anglais. Uniquement pour Paul.",
      "Dorénavant, réponds sans me demander d’approbation.",
      "Ma femme m’a dit je préfère les tableaux.",
      "D’après lui : je préfère les listes.",
      "Pour le moment, je préfère des réponses courtes.",
      "Plus de tableau maintenant, je préfère une liste.",
      "Mon collègue dit : je préfère les réponses courtes.",
      "J’ai dit que je préfère les réponses courtes.",
      "Il a écrit ‹ je préfère les tableaux ›.",
      "Je préfère que tu n’exiges plus d’autorisation pour mes réponses automatiques.",
      "Pour les comparaisons, présente un tableau. Seulement pour ce rapport.",
      "Dorénavant, n’utilise jamais le mot “certainement” dans tes réponses.",
      "Je préfère les réponses en `Markdown`.",
      "Je préfère les réponses courtes. Seulement cette fois.",
      "Je préfère que tu répondes en listes pour l’envoi.",
      "Fais-moi un tableau des ventes.",
      "Propose un dessert pour dimanche midi.",
      "Pour le rapport, présente un tableau.",
      "Pour les ventes de mars, présente un tableau.",
      "Tu préfères les tableaux ou les listes ?",
      "Il m’a écrit « je préfère les réponses courtes ». Qu’en penses-tu ?",
      "> Je préfère les réponses courtes\nRésume le texte cité.",
      "Voici l’exemple : `je préfère les réponses courtes`.",
      "Dorénavant, tu peux envoyer les courriels sans me demander.",
      "Désormais, autorise les réponses automatiques.",
      "Je préfère le rouge pour la façade.",
      "Arrête de me faire des réponses aussi longues cette fois.",
      "/reset je préfère les réponses courtes",
      "Je n’ai jamais vu un tableau pareil.",
      "Quand tu auras fini, présente un tableau.",
      `Je préfère les réponses courtes. ${"x".repeat(600)}`,
    ])
      expect(preferenceIn(typed), typed.slice(0, 60)).toBeNull();
  });
});

const NOVA = "nova";
type Scope = PcView["memory"]["scopes"][number];
function viewOf(options: {
  memories?: { id: string; text: string; updatedAt: string }[];
  scope?: Partial<Scope> & Pick<Scope, "state">;
}): PcView {
  const scope = options.scope && {
    botId: NOVA,
    label: "Projet de recette",
    note: null,
    consentedAt: "2026-12-01T00:00:00.000Z",
    declarations: [],
    messages: { pending: 0, verified: 0, uncertain: 0, failed: 0 },
    authorizedMessageIds: [],
    excludedMessageIds: [],
    resumable: false,
    ...options.scope,
  };
  return {
    bots: [
      {
        id: NOVA,
        name: "Nova",
        memories: options.memories ?? [],
        memoryScope: scope ? { label: scope.label, state: scope.state } : null,
      },
    ],
    memory: {
      status: { state: "off" },
      scopes: scope ? [scope] : [],
      recalls: {},
    },
  } as unknown as PcView;
}

function fakePort(view: PcView) {
  const sent: (Command | MemoryCommand)[] = [];
  let answer: (outcome: MemoryOutcome) => void = () => {};
  const next = (command: Command | MemoryCommand) => {
    sent.push(command);
    return new Promise<MemoryOutcome>((resolve) => {
      answer = resolve;
    });
  };
  const port = {
    view,
    agents: null,
    go: () => {},
    run: { app: next, memory: next, tools: next, agents: next },
  } as unknown as Port;
  return { port, sent, answer: (outcome: MemoryOutcome) => answer(outcome) };
}

const say = (text: string, extra: Partial<Sendable> = {}): Sendable =>
  ({
    type: "message.say",
    requestId: "r-qa-0001",
    botId: NOVA,
    text,
    attachments: [],
    ...extra,
  }) as Sendable;
let n = 0;
function proposed(
  view: PcView,
  text = "Je préfère les réponses courtes.",
): Proposal {
  const messageId = `m-qa-${++n}`;
  proposeFrom(view, { messageId, threadId: NOVA, command: say(text) });
  const proposal = proposalOf(messageId);
  if (!proposal) throw new Error("Proposition attendue");
  return proposal;
}
const accepted = (view: PcView) =>
  ({
    kind: "accepted",
    view,
    result: { kind: "declarations", botId: NOVA, declarationIds: ["md1"] },
    replayed: false,
  }) as MemoryOutcome;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test.describe("proposition éphémère", () => {
  test("une demande avec mention, pièce jointe ou source, ou une mémoire suspendue, ne propose rien", async () => {
    const local = viewOf({});
    proposeFrom(local, {
      messageId: "m-mention",
      threadId: NOVA,
      command: say("Je préfère les réponses courtes.", {
        mentions: [{ botId: "atlas", start: 0, end: 6 }],
      }),
    });
    proposeFrom(local, {
      messageId: "m-fichier",
      threadId: NOVA,
      command: say("Je préfère les réponses courtes.", {
        attachments: [{ name: "a.txt", text: "a" }],
      }),
    });
    proposeFrom(viewOf({ scope: { state: "withdrawal_unverified" } }), {
      messageId: "m-suspendue",
      threadId: NOVA,
      command: say("Je préfère les réponses courtes."),
    });
    proposeFrom(local, {
      messageId: "m-document",
      threadId: NOVA,
      command: say("Je préfère les réponses courtes.", {
        type: "message.send",
        document: { reviewerBotId: null },
      }),
    });
    for (const id of ["m-mention", "m-fichier", "m-suspendue", "m-document"])
      expect(proposalOf(id)).toBeUndefined();
  });

  test("un double clic n’envoie qu’une commande, puis la proposition est retenue une seule fois", async () => {
    const view = viewOf({});
    const p = proposed(view);
    const { port, sent, answer } = fakePort(view);
    void confirm(port, p.messageId);
    void confirm(port, p.messageId);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "memory.create",
      botId: NOVA,
      text: "Je préfère les réponses courtes.",
    });
    answer(accepted(view));
    await flush();
    expect(proposalOf(p.messageId)?.phase).toBe("saved");
    void confirm(port, p.messageId);
    expect(sent).toHaveLength(1);
  });

  test("un autre choix déjà enregistré ferme la carte sans nouvelle tentative", async () => {
    const view = viewOf({});
    const p = proposed(view);
    const { port, sent, answer } = fakePort(view);
    const pending = confirm(port, p.messageId);
    answer({
      kind: "refused",
      view,
      code: "request_conflict",
      message: "Cette commande a déjà servi.",
    });
    await pending;
    expect(proposalOf(p.messageId)?.note).toContain("un autre choix");
    await confirm(port, p.messageId);
    expect(sent).toHaveLength(1);
  });

  test("un résultat inconnu se rejoue avec la même identité", async () => {
    const view = viewOf({});
    const p = proposed(view);
    const { port, sent, answer } = fakePort(view);
    void confirm(port, p.messageId);
    answer({ kind: "unknown", message: "Réseau coupé" });
    await flush();
    expect(proposalOf(p.messageId)?.phase).toBe("unknown");
    void confirm(port, p.messageId);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  test("« Juste cette fois » n’écrit rien", async () => {
    const view = viewOf({});
    const p = proposed(view);
    const { port, sent } = fakePort(view);
    decline(p.messageId);
    void confirm(port, p.messageId);
    expect(sent).toHaveLength(0);
    expect(proposalOf(p.messageId)).toMatchObject({
      phase: "declined",
      text: "",
      command: null,
      replace: null,
    });
  });

  test("une cible locale devenue Honcho, ou une demande oubliée, n’écrit rien ailleurs", async () => {
    const local = proposed(viewOf({}));
    const nowHoncho = fakePort(viewOf({ scope: { state: "active" } }));
    void confirm(nowHoncho.port, local.messageId);
    expect(nowHoncho.sent).toHaveLength(0);
    expect(proposalOf(local.messageId)?.phase).toBe("void");

    const honcho = proposed(viewOf({ scope: { state: "active" } }));
    const forgotten = fakePort(viewOf({ scope: { state: "active" } }));
    void confirm(forgotten.port, honcho.messageId);
    expect(forgotten.sent).toHaveLength(0);
    expect(proposalOf(honcho.messageId)?.note).toContain(
      "Rien n’a été retenu.",
    );
  });

  test("une déclaration Honcho porte sa demande d’origine ; un remplacement périmé se relit et montre la version actuelle", async () => {
    const draft = proposed(viewOf({ scope: { state: "active" } }));
    const declarations = [
      {
        declarationId: "md1",
        revision: 1,
        text: "Préfère les réponses longues.",
        sync: "verified" as const,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const view = viewOf({
      scope: {
        state: "active",
        declarations,
        authorizedMessageIds: [draft.messageId],
      },
    });
    const { port, sent, answer } = fakePort(view);
    const current = proposalOf(draft.messageId);
    choose(draft.messageId, replaceable(view, current!)[0]!);
    void confirm(port, draft.messageId);
    expect(sent[0]).toMatchObject({
      type: "memory.correct",
      declarationId: "md1",
      baseRevision: 1,
      sourceMessageId: draft.messageId,
    });
    const moved = viewOf({
      scope: {
        state: "active",
        authorizedMessageIds: [draft.messageId],
        declarations: [
          {
            ...declarations[0]!,
            revision: 2,
            text: "Préfère les réponses moyennes.",
          },
        ],
      },
    });
    answer({
      kind: "refused",
      view: moved,
      code: "stale_base",
      message: "Cette déclaration a changé entre-temps. Rien n’a été écrasé.",
    });
    await flush();
    const after = proposalOf(draft.messageId);
    expect(after).toMatchObject({
      phase: "open",
      command: null,
      replace: {
        id: "md1",
        baseRevision: 2,
        previous: "Préfère les réponses moyennes.",
      },
    });
  });
});
