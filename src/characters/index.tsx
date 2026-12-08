import { useEffect, useRef, useState } from "react";
import { Plus, Check, Trash2, RefreshCw } from "lucide-react";
import catalogue from "../../server/assets/mascots.json";
import {
  CONTEXT_SIZES,
  DEFAULT_CONTEXT_SIZE,
  DEFAULT_REPLY_STYLE,
  ENGINE_KINDS,
  REPLY_STYLES,
  LIMITS,
  type BotView,
  type Command,
  type CommandOf,
  type ContextSize,
  type EngineKind,
  type ReplyStyle,
} from "../../server/src/protocol";
import type { AppOutcome, Port } from "../port";
import { uid } from "../api";
import { Mascot } from "../Mascot";
import { ToolGrants } from "../tools";
import { HonchoMemory } from "../memory";
import { ENGINE_LABELS, useDiagnostics } from "../governance";
import {
  isPlainBehavior,
  isPurgedEntry,
  listPendingCreates,
  removePendingCreate,
  writePendingCreate,
  type PendingCreate,
} from "./pending-create";
import { CHARACTER_TEMPLATES, type CharacterTemplate } from "./templates";
import "./style.css";
const deletionLabels: Record<string, string> = {
  messages: "Messages",
  files: "Fichiers",
  deliverables: "Documents",
  publications: "Publications",
  memories: "Souvenirs",
  waiting: "Travaux en attente",
  keptReplies: "Réponses conservées ailleurs",
  keptDeliverables: "Documents conservés ailleurs",
  keptMentions: "Mentions conservées ailleurs",
  tasks: "Tâches",
  routines: "Routines",
};
type Accepted = Extract<AppOutcome, { kind: "accepted" }>;
export function useAction(port: Port) {
  const lock = useRef(false),
    held = useRef<{
      command: Command;
      done?: (result: Accepted) => void;
    } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [uncertain, setUncertain] = useState(false);
  async function perform(command: Command, done?: (result: Accepted) => void) {
    if (lock.current) return;
    const action = held.current ?? { command, done };
    held.current = action;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await port.run.app(action.command);
      if (result.kind === "accepted") {
        held.current = null;
        setUncertain(false);
        action.done?.(result);
      } else {
        setError(result.message);
        if (result.kind === "unknown") setUncertain(true);
        else {
          held.current = null;
          setUncertain(false);
        }
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    perform,
    disabled: busy || uncertain,
    feedback: (
      <>
        {error && (
          <p className="notice" role="alert">
            {error}
          </p>
        )}
        {uncertain && (
          <button
            className="outline"
            disabled={busy}
            onClick={() => {
              if (held.current) void perform(held.current.command);
            }}
          >
            Réessayer la même action
            <RefreshCw size={15} />
          </button>
        )}
      </>
    ),
  };
}
function Appearance({
  name,
  setName,
  title,
  setTitle,
  shape,
  setShape,
  color,
  setColor,
}: {
  name: string;
  setName: (s: string) => void;
  title: string;
  setTitle: (s: string) => void;
  shape: string;
  setShape: (s: string) => void;
  color: string;
  setColor: (s: string) => void;
}) {
  return (
    <>
      <Mascot shape={shape} color={color} size={84} animated />
      <label>
        Son petit nom
        <input
          required
          maxLength={24}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        Son rôle
        <input
          maxLength={60}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label>
        Sa forme
        <select value={shape} onChange={(e) => setShape(e.target.value)}>
          {catalogue.shapes.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Sa couleur
        <input
          type="color"
          value={color}
          onChange={(e) => setColor(e.target.value)}
        />
      </label>
    </>
  );
}
const REPLY_STYLE_LABELS: Record<ReplyStyle, string> = {
  concise: "Court",
  normal: "Normal",
  detailed: "Détaillé",
};
const CONTEXT_SIZE_LABELS: Record<ContextSize, string> = {
  short: "Court",
  standard: "Standard",
  long: "Long",
};
function Behavior({
  instructions,
  setInstructions,
  replyStyle,
  setReplyStyle,
  contextSize,
  setContextSize,
}: {
  instructions: string;
  setInstructions: (s: string) => void;
  replyStyle: ReplyStyle;
  setReplyStyle: (s: ReplyStyle) => void;
  contextSize: ContextSize;
  setContextSize: (s: ContextSize) => void;
}) {
  return (
    <>
      <label>
        Consignes personnelles
        <textarea
          maxLength={LIMITS.botInstructionsChars}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </label>
      <div className="ez-character-columns">
        <label>
          Style des réponses
          <select
            value={replyStyle}
            onChange={(e) => {
              const value = REPLY_STYLES.find((s) => s === e.target.value);
              if (value) setReplyStyle(value);
            }}
          >
            {REPLY_STYLES.map((s) => (
              <option key={s} value={s}>
                {REPLY_STYLE_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Contexte relu
          <select
            value={contextSize}
            onChange={(e) => {
              const value = CONTEXT_SIZES.find((s) => s === e.target.value);
              if (value) setContextSize(value);
            }}
          >
            {CONTEXT_SIZES.map((s) => (
              <option key={s} value={s}>
                {CONTEXT_SIZE_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
  );
}
const BLANK = {
  name: "",
  title: "",
  shape: "sprout",
  color: "#8de343",
  instructions: "",
  replyStyle: DEFAULT_REPLY_STYLE,
  contextSize: DEFAULT_CONTEXT_SIZE,
};
export function CharacterCreate({ port }: { port: Port }) {
  const spaceId = port.view.spaceId;
  const [initialEntries] = useState<PendingCreate[]>(() => {
    const alive = new Set(port.view.bots.map((b) => b.id));
    const kept: PendingCreate[] = [];
    for (const entry of listPendingCreates(spaceId)) {
      if (
        (entry.created && !alive.has(entry.created.botId)) ||
        isPurgedEntry(entry, port.view.purged.botIds)
      )
        removePendingCreate(spaceId, entry.create.requestId);
      else kept.push(entry);
    }
    return kept;
  });
  const first = initialEntries[0] ?? null;
  const [templateId, setTemplateId] = useState<string | null>(
      first?.templateId ?? null,
    ),
    [name, setName] = useState(first?.create.name ?? BLANK.name),
    [title, setTitle] = useState(first?.create.title ?? BLANK.title),
    [shape, setShape] = useState(first?.create.shape ?? BLANK.shape),
    [color, setColor] = useState(first?.create.color ?? BLANK.color),
    [instructions, setInstructions] = useState(
      first?.behavior.instructions ?? BLANK.instructions,
    ),
    [replyStyle, setReplyStyle] = useState<ReplyStyle>(
      first?.behavior.replyStyle ?? BLANK.replyStyle,
    ),
    [contextSize, setContextSize] = useState<ContextSize>(
      first?.behavior.contextSize ?? BLANK.contextSize,
    );
  /** Persisted per space and per requestId until creation and behavior save both finish. */
  const [pendingEntries, setPendingEntries] =
      useState<PendingCreate[]>(initialEntries),
    [busy, setBusy] = useState(false),
    [formError, setFormError] = useState(""),
    [entryErrors, setEntryErrors] = useState<Record<string, string>>({}),
    [refusedUpdates, setRefusedUpdates] = useState<Record<string, boolean>>({});
  const lock = useRef(false);
  useEffect(() => {
    const alive = new Set(port.view.bots.map((b) => b.id));
    const dead = pendingEntries.filter(
      (entry) =>
        (entry.created && !alive.has(entry.created.botId)) ||
        isPurgedEntry(entry, port.view.purged.botIds),
    );
    if (!dead.length) return;
    for (const entry of dead)
      removePendingCreate(spaceId, entry.create.requestId);
    const deadIds = new Set(dead.map((entry) => entry.create.requestId));
    setPendingEntries((prev) =>
      prev.filter((entry) => !deadIds.has(entry.create.requestId)),
    );
    setEntryErrors((prev) => {
      const copy = { ...prev };
      for (const id of deadIds) delete copy[id];
      return copy;
    });
    setRefusedUpdates((prev) => {
      const copy = { ...prev };
      for (const id of deadIds) delete copy[id];
      return copy;
    });
    if (pendingEntries.length === dead.length) {
      setFormError("");
      pick(null);
    }
  }, [spaceId, port.view.bots, port.view.purged.botIds, pendingEntries]);
  function upsertPending(entry: PendingCreate) {
    writePendingCreate(spaceId, entry);
    setPendingEntries((prev) => {
      const index = prev.findIndex(
        (item) => item.create.requestId === entry.create.requestId,
      );
      if (index === -1) return [...prev, entry];
      const copy = [...prev];
      copy[index] = entry;
      return copy;
    });
  }
  function dropPending(requestId: string) {
    removePendingCreate(spaceId, requestId);
    setPendingEntries((prev) =>
      prev.filter((item) => item.create.requestId !== requestId),
    );
    setEntryErrors((prev) => {
      if (!(requestId in prev)) return prev;
      const copy = { ...prev };
      delete copy[requestId];
      return copy;
    });
    setRefusedUpdates((prev) => {
      if (!prev[requestId]) return prev;
      const copy = { ...prev };
      delete copy[requestId];
      return copy;
    });
  }
  function pick(template: CharacterTemplate | null) {
    const source = template ?? BLANK;
    setTemplateId(template?.id ?? null);
    setName(source.name);
    setTitle(source.title);
    setShape(source.shape);
    setColor(source.color);
    setInstructions(source.instructions);
    setReplyStyle(source.replyStyle);
    setContextSize(source.contextSize);
  }
  async function sendBehavior(entry: PendingCreate, freshRequestId: boolean) {
    const created = entry.created;
    if (!created) return;
    const nextEntry = freshRequestId
      ? { ...entry, updateRequestId: uid() }
      : entry;
    upsertPending(nextEntry);
    const command: CommandOf<"bot.update"> = {
      type: "bot.update",
      requestId: nextEntry.updateRequestId,
      botId: created.botId,
      instructions: nextEntry.behavior.instructions,
      replyStyle: nextEntry.behavior.replyStyle,
      contextSize: nextEntry.behavior.contextSize,
    };
    const result = await port.run.app(command);
    if (result.kind === "accepted") {
      dropPending(nextEntry.create.requestId);
      port.go({ page: "characters", botId: created.botId });
      return;
    }
    setEntryErrors((prev) => ({
      ...prev,
      [nextEntry.create.requestId]: result.message,
    }));
    setRefusedUpdates((prev) => ({
      ...prev,
      [nextEntry.create.requestId]: result.kind !== "unknown",
    }));
  }
  async function runCreate(entry: PendingCreate) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFormError("");
    setEntryErrors((prev) => {
      if (!(entry.create.requestId in prev)) return prev;
      const copy = { ...prev };
      delete copy[entry.create.requestId];
      return copy;
    });
    try {
      if (entry.created) {
        await sendBehavior(
          entry,
          Boolean(refusedUpdates[entry.create.requestId]),
        );
        return;
      }
      upsertPending(entry);
      const result = await port.run.app(entry.create);
      if (result.kind === "accepted") {
        if (result.result.kind !== "bot") {
          dropPending(entry.create.requestId);
          return;
        }
        const botId = result.result.botId;
        if (isPlainBehavior(entry.behavior)) {
          dropPending(entry.create.requestId);
          port.go({ page: "characters", botId });
          return;
        }
        const withBot: PendingCreate = {
          ...entry,
          created: { botId, name: entry.create.name },
        };
        upsertPending(withBot);
        await sendBehavior(withBot, false);
        return;
      }
      if (result.kind === "unknown") {
        setEntryErrors((prev) => ({
          ...prev,
          [entry.create.requestId]: result.message,
        }));
      } else {
        dropPending(entry.create.requestId);
        setFormError(result.message);
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const hasPending = pendingEntries.length > 0;
  return (
    <div className="ez-character">
      <h2>Un nouveau compagnon.</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const entry: PendingCreate = {
            create: {
              type: "bot.create",
              requestId: uid(),
              name,
              title,
              shape,
              color,
            },
            behavior: { instructions, replyStyle, contextSize },
            templateId,
            created: null,
            updateRequestId: uid(),
            knownBotIds: [
              ...port.view.bots.map((b) => b.id),
              ...port.view.purged.botIds,
            ],
          };
          void runCreate(entry);
        }}
      >
        <fieldset disabled={busy || hasPending}>
          <div
            className="ez-character-templates"
            role="group"
            aria-label="Partir d’un modèle"
          >
            <h3>Partir d’un modèle</h3>
            <div className="ez-character-template-grid">
              <button
                type="button"
                className="ez-character-template"
                aria-pressed={templateId === null}
                onClick={() => pick(null)}
              >
                <Plus size={22} />
                <strong>Personnage vierge</strong>
                <small>Tout est à définir.</small>
              </button>
              {CHARACTER_TEMPLATES.map((template) => (
                <button
                  type="button"
                  key={template.id}
                  className="ez-character-template"
                  aria-pressed={templateId === template.id}
                  onClick={() => pick(template)}
                >
                  <Mascot
                    shape={template.shape}
                    color={template.color}
                    size={36}
                  />
                  <strong>{template.name}</strong>
                  <small>{template.summary}</small>
                </button>
              ))}
            </div>
          </div>
          <Appearance
            {...{
              name,
              setName,
              title,
              setTitle,
              shape,
              setShape,
              color,
              setColor,
            }}
          />
          <Behavior
            {...{
              instructions,
              setInstructions,
              replyStyle,
              setReplyStyle,
              contextSize,
              setContextSize,
            }}
          />
          <button className="black">
            Créer le personnage
            <Plus size={16} />
          </button>
        </fieldset>
      </form>
      {!hasPending && formError && (
        <p className="notice" role="alert">
          {formError}
        </p>
      )}
      {!busy &&
        pendingEntries.map((entry) => {
          const entryError = entryErrors[entry.create.requestId] ?? "";
          return entry.created ? (
            <div key={entry.create.requestId} className="notice" role="alert">
              <strong>
                {entry.created.name} est créé, mais ses consignes ne sont pas
                encore enregistrées.
              </strong>
              {entryError && <p>{entryError}</p>}
              <div className="actions">
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => void runCreate(entry)}
                >
                  {refusedUpdates[entry.create.requestId]
                    ? "Réessayer d’enregistrer les consignes"
                    : "Réessayer la même action"}
                  <RefreshCw size={15} />
                </button>
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => {
                    const target = entry.created!.botId;
                    dropPending(entry.create.requestId);
                    port.go({ page: "characters", botId: target });
                  }}
                >
                  Ouvrir le personnage
                </button>
              </div>
            </div>
          ) : (
            <div key={entry.create.requestId} className="notice" role="alert">
              <strong>
                Création de {entry.create.name} en attente de confirmation.
              </strong>
              {entryError ? (
                <p>{entryError}</p>
              ) : (
                <p>
                  La réponse précédente a été interrompue. Réessayez avec le
                  même identifiant pour éviter un doublon.
                </p>
              )}
              <div className="actions">
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => void runCreate(entry)}
                >
                  Réessayer la même action
                  <RefreshCw size={15} />
                </button>
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => dropPending(entry.create.requestId)}
                >
                  Abandonner cette reprise
                </button>
              </div>
            </div>
          );
        })}
    </div>
  );
}
export function CharacterPanel({ port, botId }: { port: Port; botId: string }) {
  const bot = port.view.bots.find((b) => b.id === botId);
  if (!bot)
    return (
      <div className="empty">
        <h2>Ce personnage n’est plus disponible.</h2>
        <button
          className="outline"
          onClick={() => port.go({ page: "characters" })}
        >
          Créer un personnage
          <Plus size={16} />
        </button>
      </div>
    );
  return <Profile key={bot.id} port={port} bot={bot} />;
}
function Profile({ port, bot }: { port: Port; bot: BotView }) {
  const [name, setName] = useState(bot.name),
    [title, setTitle] = useState(bot.title),
    [shape, setShape] = useState(bot.shape),
    [color, setColor] = useState(bot.color),
    [instructions, setInstructions] = useState(bot.instructions),
    [replyStyle, setReplyStyle] = useState(bot.replyStyle),
    [contextSize, setContextSize] = useState(bot.contextSize),
    [memory, setMemory] = useState("");
  const profile = useAction(port),
    addMemory = useAction(port),
    reset = useAction(port);
  return (
    <div className="ez-character">
      <div className="ez-character-heading">
        <div>
          <span className="card-label">VOTRE COMPAGNON</span>
          <h2>Un compagnon à votre image.</h2>
          <span className="badge ez-character-engine">
            Moteur : {engineName(bot.engine)}
          </span>
        </div>
        <button
          className="outline"
          onClick={() => port.go({ page: "chat", botId: bot.id })}
        >
          Ouvrir son fil
        </button>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void profile.perform({
            type: "bot.update",
            requestId: uid(),
            botId: bot.id,
            name,
            title,
            shape,
            color,
            instructions,
            replyStyle,
            contextSize,
          });
        }}
      >
        <fieldset disabled={profile.disabled}>
          <Appearance
            {...{
              name,
              setName,
              title,
              setTitle,
              shape,
              setShape,
              color,
              setColor,
            }}
          />
          <Behavior
            {...{
              instructions,
              setInstructions,
              replyStyle,
              setReplyStyle,
              contextSize,
              setContextSize,
            }}
          />
          <button className="black">
            Enregistrer le profil
            <Check size={16} />
          </button>
        </fieldset>
      </form>
      {profile.feedback}
      <button
        className="outline"
        disabled={reset.disabled}
        onClick={() =>
          void reset.perform(
            {
              type: "bot.update",
              requestId: uid(),
              botId: bot.id,
              reset: true,
            },
            () => {
              setShape(bot.defaultShape);
              setColor(bot.defaultColor);
            },
          )
        }
      >
        Rétablir la forme et la couleur
        <RefreshCw size={15} />
      </button>
      {reset.feedback}
      <EngineSettings port={port} bot={bot} />
      <ToolGrants port={port} bot={bot} />
      {bot.memoryScope === null && (
        <section>
          <h3>Sa mémoire</h3>
          <p>
            Ces souvenirs appartiennent uniquement à {bot.name}.{" "}
            {bot.memoryChars} / {LIMITS.memoryTotalChars} caractères.
          </p>
          {bot.memories.map((item) => (
            <MemoryEditor
              key={item.id}
              port={port}
              botId={bot.id}
              memory={item}
            />
          ))}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const captured = memory;
              void addMemory.perform(
                {
                  type: "memory.create",
                  requestId: uid(),
                  botId: bot.id,
                  text: memory,
                },
                () =>
                  setMemory((current) => (current === captured ? "" : current)),
              );
            }}
          >
            <fieldset disabled={addMemory.disabled}>
              <label>
                Un souvenir à garder
                <textarea
                  required
                  maxLength={LIMITS.memoryChars}
                  value={memory}
                  onChange={(e) => setMemory(e.target.value)}
                  placeholder="Quelque chose à retenir…"
                />
              </label>
              <button className="outline">
                Ajouter à sa mémoire
                <Plus size={16} />
              </button>
            </fieldset>
          </form>
          {addMemory.feedback}
        </section>
      )}
      <HonchoMemory port={port} bot={bot} />
      <DeleteCharacter port={port} bot={bot} />
    </div>
  );
}
function MemoryEditor({
  port,
  botId,
  memory,
}: {
  port: Port;
  botId: string;
  memory: BotView["memories"][number];
}) {
  const [editing, setEditing] = useState(false),
    [text, setText] = useState(memory.text),
    [base, setBase] = useState(memory.updatedAt),
    [confirm, setConfirm] = useState(false);
  const action = useAction(port);
  return (
    <div className="ez-character-memory">
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.perform(
              {
                type: "memory.update",
                requestId: uid(),
                botId,
                memoryId: memory.id,
                text,
                baseUpdatedAt: base,
              },
              () => setEditing(false),
            );
          }}
        >
          <fieldset disabled={action.disabled}>
            <label>
              Modifier le souvenir
              <textarea
                required
                maxLength={LIMITS.memoryChars}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            {base !== memory.updatedAt && (
              <div className="notice">
                <strong>Ce souvenir a été modifié ailleurs.</strong>
                <p>Valeur actuelle : {memory.text}</p>
                <button
                  type="button"
                  className="outline"
                  onClick={() => {
                    setText(memory.text);
                    setBase(memory.updatedAt);
                  }}
                >
                  Reprendre la version actuelle
                </button>
                <button
                  type="button"
                  className="outline"
                  onClick={() => setBase(memory.updatedAt)}
                >
                  Garder mon texte sur cette base
                </button>
              </div>
            )}
            <button className="outline">Enregistrer ce souvenir</button>
            <button
              type="button"
              className="outline"
              onClick={() => setEditing(false)}
            >
              Annuler
            </button>
          </fieldset>
        </form>
      ) : (
        <>
          <p>{memory.text}</p>
          <div className="actions">
            <button
              className="outline"
              onClick={() => {
                setText(memory.text);
                setBase(memory.updatedAt);
                setEditing(true);
              }}
            >
              Modifier le souvenir
            </button>
            <button className="outline" onClick={() => setConfirm(true)}>
              Supprimer le souvenir
            </button>
          </div>
        </>
      )}
      {confirm && (
        <div className="notice">
          <p>
            Supprimer définitivement ce souvenir de{" "}
            {port.view.bots.find((b) => b.id === botId)?.name} ?
          </p>
          <button
            className="outline"
            disabled={action.disabled}
            onClick={() =>
              void action.perform({
                type: "memory.delete",
                requestId: uid(),
                botId,
                memoryId: memory.id,
              })
            }
          >
            Confirmer la suppression du souvenir
          </button>
          <button className="outline" onClick={() => setConfirm(false)}>
            Conserver
          </button>
        </div>
      )}
      {action.feedback}
    </div>
  );
}
const engineName = (engine: EngineKind | null) =>
  engine ? ENGINE_LABELS[engine] : "par défaut du serveur";
function EngineSettings({ port, bot }: { port: Port; bot: BotView }) {
  const providers = useDiagnostics(port).data?.providers ?? [];
  const defaultKind = providers.find((p) => p.isDefault)?.engine ?? null;
  /** The engine this editor was opened on. Another one in the view means a change made elsewhere. */
  const [base, setBase] = useState(bot.engine),
    [kind, setKind] = useState<EngineKind | "">(bot.engine ?? ""),
    [model, setModel] = useState(bot.choice.model ?? ""),
    [effort, setEffort] = useState(bot.choice.effort ?? ""),
    [speed, setSpeed] = useState(bot.choice.speed);
  const action = useAction(port);
  const onDefault = !kind || kind === defaultKind;
  const catalog =
    onDefault && port.view.engine.state === "ready"
      ? port.view.engine.models
      : null;
  const provider = providers.find((p) => p.engine === kind);
  const models = catalog
    ? catalog.map((m) => ({ id: m.id, name: m.displayName }))
    : !onDefault && provider?.state === "ready"
      ? provider.models.map((id) => ({ id, name: id }))
      : null;
  /** A configured engine still loading its catalog. The server loads it on save and keeps that engine's default model. */
  const cold =
    !models &&
    (onDefault
      ? port.view.engine.state === "starting"
      : provider?.state === "starting");
  const selected =
    catalog?.find((m) => m.id === model) ?? catalog?.find((m) => m.isDefault);
  const choices = providers.length
    ? providers
    : bot.engine
      ? [{ engine: bot.engine, configured: true }]
      : [];
  const conflict = bot.engine !== base && !action.disabled;
  const save = (
    <button className="outline" disabled={conflict}>
      Enregistrer le choix du moteur
      <Check size={16} />
    </button>
  );
  const takeCurrent = () => {
    setBase(bot.engine);
    setKind(bot.engine ?? "");
    setModel(bot.choice.model ?? "");
    setEffort(bot.choice.effort ?? "");
    setSpeed(bot.choice.speed);
  };
  return (
    <section aria-label="Moteur de réponse">
      <h3>Moteur de réponse</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (bot.engine !== base || (!models && !cold)) return;
          const engine = kind || null;
          void action.perform(
            {
              type: "bot.configure",
              requestId: uid(),
              botId: bot.id,
              model: (models && model) || null,
              effort: (models && effort) || null,
              speed: models ? speed : "standard",
              // Left out when unchanged: the server then refuses with stale_base if the engine moves during its check.
              ...(engine === base ? {} : { engine }),
            },
            () => setBase(engine),
          );
        }}
      >
        <fieldset disabled={action.disabled}>
          <label>
            Moteur
            <select
              value={kind}
              onChange={(e) => {
                setKind(ENGINE_KINDS.find((k) => k === e.target.value) ?? "");
                setModel("");
                setEffort("");
                setSpeed("standard");
              }}
            >
              <option value="">
                Moteur par défaut du serveur
                {defaultKind ? ` (${ENGINE_LABELS[defaultKind]})` : ""}
              </option>
              {choices.map((p) => (
                <option
                  key={p.engine}
                  value={p.engine}
                  disabled={!p.configured}
                >
                  {ENGINE_LABELS[p.engine]}
                  {p.configured ? "" : " (non configuré)"}
                </option>
              ))}
            </select>
          </label>
          {conflict && (
            <div className="notice" role="alert">
              <strong>
                Le moteur de {bot.name} a changé ailleurs, par exemple dans un
                autre onglet.
              </strong>
              <p>
                Moteur actuel : {engineName(bot.engine)}. Rien n’a été écrasé.
              </p>
              <button type="button" className="outline" onClick={takeCurrent}>
                Reprendre le réglage actuel
              </button>
              <button
                type="button"
                className="outline"
                onClick={() => setBase(bot.engine)}
              >
                Garder mon choix sur cette base
              </button>
            </div>
          )}
          {cold ? (
            <>
              <p className="notice">
                Modèle par défaut du moteur (catalogue chargé à la première
                utilisation).
              </p>
              {save}
            </>
          ) : !models ? (
            <p className="notice">
              Le catalogue du moteur est indisponible. Aucun réglage n’a été
              changé.
            </p>
          ) : (
            <>
              <label>
                Modèle
                <select
                  value={model}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setEffort("");
                    setSpeed("standard");
                  }}
                >
                  <option value="">Choix par défaut du moteur</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Effort
                <select
                  value={effort}
                  onChange={(e) => setEffort(e.target.value)}
                >
                  <option value="">Effort par défaut</option>
                  {selected?.efforts.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Vitesse
                <select
                  value={speed}
                  onChange={(e) => setSpeed(e.target.value)}
                >
                  <option value="standard">Standard</option>
                  {selected?.speeds
                    .filter((s) => s.id !== "standard")
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </label>
              {save}
            </>
          )}
        </fieldset>
      </form>
      {action.feedback}
    </section>
  );
}
function DeleteCharacter({ port, bot }: { port: Port; bot: BotView }) {
  const [open, setOpen] = useState(false),
    [name, setName] = useState("");
  const action = useAction(port);
  const [counts, setCounts] = useState(() => bot.deletion);
  const countsChanged = Object.entries(counts).some(
    ([key, value]) => bot.deletion[key as keyof typeof counts] !== value,
  );
  return (
    <section className="ez-character-delete">
      <h3>Supprimer ce personnage</h3>
      <p>
        Cette suppression est définitive. Les copies exportées et les systèmes
        externes ne sont pas effacés.
      </p>
      {!open ? (
        <button
          className="outline"
          onClick={() => {
            setCounts(bot.deletion);
            setOpen(true);
          }}
        >
          Examiner la suppression
          <Trash2 size={15} />
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (countsChanged) return;
            void action.perform(
              {
                type: "bot.delete",
                requestId: uid(),
                botId: bot.id,
                confirmName: name,
                expected: counts,
              },
              (r) => {
                if (r.result.kind === "botDeleted")
                  port.go(
                    r.result.nextBotId
                      ? { page: "chat", botId: r.result.nextBotId }
                      : { page: "characters" },
                  );
              },
            );
          }}
        >
          <fieldset disabled={action.disabled}>
            <p>Éléments contrôlés au moment de l’ouverture :</p>
            <dl>
              {Object.entries(counts).map(([key, value]) => (
                <div key={key}>
                  <dt>{deletionLabels[key] ?? key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {countsChanged && (
              <div role="alert">
                <p>
                  Les éléments à supprimer ont changé. Vérifiez les nouveaux
                  décomptes.
                </p>
                <dl>
                  {Object.entries(bot.deletion).map(([key, value]) => (
                    <div key={key}>
                      <dt>{deletionLabels[key] ?? key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
                <button
                  type="button"
                  onClick={() => {
                    setCounts(bot.deletion);
                    setName("");
                  }}
                >
                  Actualiser les décomptes
                </button>
              </div>
            )}
            <label>
              Recopier le nom « {bot.name} »
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <button
              className="black"
              disabled={countsChanged || name !== bot.name}
            >
              Supprimer définitivement {bot.name}
            </button>
            <button
              type="button"
              className="outline"
              onClick={() => setOpen(false)}
            >
              Annuler
            </button>
          </fieldset>
        </form>
      )}
      {action.feedback}
    </section>
  );
}
