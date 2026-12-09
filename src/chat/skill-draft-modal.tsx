import { useEffect, useRef, useState } from "react";
import { captureThreadSkill, createSkillDraft } from "../api";
import type { Port } from "../port";
import "../projects/projects.css";

type Props = { port: Port; botId: string; threadId: string; close(): void };
type Step =
  | { kind: "loading" }
  | { kind: "editing"; error: string }
  | { kind: "saving" }
  | { kind: "saved"; slug: string };

const LABEL = { display: "grid", gap: 4 } as const;

/** Captures the thread as an editable `SKILL.md` draft. Saving creates an inactive draft; only Governance approves it. */
export function SkillDraftModal({ port, botId, threadId, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [slug, setSlug] = useState("");
  const [text, setText] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    captureThreadSkill(botId, threadId).then(
      (draft) => {
        if (!live) return;
        setSlug(draft.slug);
        setText(draft.text);
        setStep({ kind: "editing", error: "" });
      },
      (error: Error) =>
        live && setStep({ kind: "editing", error: error.message }),
    );
    return () => {
      live = false;
    };
  }, [botId, threadId]);

  async function save() {
    setStep({ kind: "saving" });
    try {
      await createSkillDraft(slug, text);
      setStep({ kind: "saved", slug });
    } catch (error) {
      setStep({ kind: "editing", error: (error as Error).message });
    }
  }

  return (
    <dialog
      ref={dialog}
      className="projects-dialog"
      style={{ width: "min(calc(100% - 32px), 760px)" }}
      aria-labelledby="ez-skill-draft-title"
      onCancel={(event) => {
        event.preventDefault();
        if (step.kind !== "saving") close();
      }}
    >
      <h2 id="ez-skill-draft-title">Enseigner une compétence</h2>
      <p className="notice">
        Le brouillon reste inactif. Il n’entre dans aucun tour de chat tant que
        vous ne l’avez pas relu et approuvé par son empreinte SHA-256 dans
        Préférences → Gouvernance → Compétences.
      </p>
      {step.kind === "loading" ? (
        <p role="status">Capture du fil…</p>
      ) : step.kind === "saved" ? (
        <>
          <p role="status">
            Brouillon enregistré : {step.slug}. Il est inactif.
          </p>
          <button
            type="button"
            className="black"
            onClick={() => {
              close();
              port.go({ page: "governance", tab: "skills" });
            }}
          >
            Relire dans Gouvernance → Compétences
          </button>
          <button type="button" className="outline" onClick={close}>
            Fermer
          </button>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset
            disabled={step.kind === "saving"}
            style={{ display: "grid", gap: 12 }}
          >
            <label style={LABEL}>
              Nom du dossier
              <input
                required
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
              />
            </label>
            <label style={LABEL}>
              Contenu de SKILL.md
              <textarea
                required
                rows={18}
                spellCheck={false}
                style={{ fontFamily: "monospace", width: "100%" }}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </label>
            {step.kind === "editing" && step.error && (
              <p className="notice" role="alert">
                {step.error}
              </p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button className="black" disabled={!slug || !text.trim()}>
                Enregistrer le brouillon
              </button>
              <button type="button" className="outline" onClick={close}>
                Annuler
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </dialog>
  );
}
