import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Plus, X } from "lucide-react";
import { Mascot } from "../Mascot";
import { CHARACTER_TEMPLATES, type CharacterTemplate } from "./templates";

/** The first tile: a Bot with nothing filled in. */
const BLANK_TILE = {
  id: "vierge",
  name: "Bot vierge",
  summary: "Tout est à définir.",
} as const;

/**
 * « Nouveau Bot »: a sheet at the bottom of a phone, a dialog on a PC, mounted while it is open. It first shows the
 * templates as large tiles to scroll through; « Choisir » continues to the creation form in the same sheet.
 */
export function CreateSheet({
  close,
  form,
}: {
  /** Told once the sheet has closed: Échap, « Fermer » or a click beside it. The focus is back on its opener. */
  close: () => void;
  /** The creation form, filled from the template (null: blank). */
  form: (template: CharacterTemplate | null) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  // undefined: the choice of a template; null: the blank Bot.
  const [chosen, setChosen] = useState<CharacterTemplate | null | undefined>(
    undefined,
  );
  // The tile to give the focus back to when the person comes back to the templates.
  const [back, setBack] = useState<string | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  // The dialog closes itself first, so the browser gives the focus back to « Nouveau Bot ».
  const dismiss = () => dialog.current?.close();
  useEffect(() => {
    const sheet = dialog.current;
    if (!sheet?.open) return;
    if (chosen !== undefined)
      sheet.querySelector<HTMLElement>(".ez-create-sheet-body input")?.focus();
    else if (back)
      sheet
        .querySelector<HTMLElement>(`[data-template="${back}"] button`)
        ?.focus();
  }, [chosen, back]);
  return (
    <dialog
      ref={dialog}
      className="ez-create-sheet"
      aria-labelledby={title}
      onClose={close}
      onClick={(e) => {
        // A click on the backdrop, outside the sheet, closes it.
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div className="ez-create-sheet-in">
        <div className="ez-create-sheet-head">
          <span className="ez-create-sheet-grab" aria-hidden="true" />
          <SheetTop
            title={title}
            choosing={chosen === undefined}
            back={() => {
              setBack(chosen?.id ?? BLANK_TILE.id);
              setChosen(undefined);
            }}
            close={dismiss}
          />
        </div>
        <div className="ez-create-sheet-body">
          {chosen === undefined ? (
            <TemplateTiles choose={setChosen} />
          ) : (
            // A new template starts a new form.
            <div key={chosen?.id ?? BLANK_TILE.id}>{form(chosen)}</div>
          )}
        </div>
      </div>
    </dialog>
  );
}

/** Back to the templates while in the form, the title of the step, and close. */
function SheetTop({
  title,
  choosing,
  back,
  close,
}: {
  title: string;
  choosing: boolean;
  back: () => void;
  close: () => void;
}) {
  return (
    <div className="ez-create-sheet-top">
      {choosing ? (
        <span />
      ) : (
        <button
          type="button"
          className="ez-create-sheet-round"
          aria-label="Changer de modèle"
          title="Changer de modèle"
          onClick={back}
        >
          <ArrowLeft size={18} aria-hidden="true" />
        </button>
      )}
      <h2 id={title}>{choosing ? "Choisir un modèle" : "Créer un Bot"}</h2>
      <button
        type="button"
        className="ez-create-sheet-round"
        aria-label="Fermer"
        title="Fermer"
        onClick={close}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

/** The templates, one large tile at a time, with a dot per tile under them. */
function TemplateTiles({
  choose,
}: {
  choose: (template: CharacterTemplate | null) => void;
}) {
  const [shown, setShown] = useState(0);
  const tiles: (CharacterTemplate | null)[] = [null, ...CHARACTER_TEMPLATES];
  return (
    <>
      <ul
        className="ez-template-tiles"
        aria-label="Modèles"
        onScroll={(e) => {
          const strip = e.currentTarget;
          const tile = strip.firstElementChild?.clientWidth ?? 1;
          setShown(Math.round(strip.scrollLeft / tile));
        }}
      >
        {tiles.map((template) => {
          const tile = template ?? BLANK_TILE;
          return (
            <li key={tile.id} data-template={tile.id}>
              {template ? (
                <Mascot
                  shape={template.shape}
                  color={template.color}
                  size={64}
                />
              ) : (
                <span className="ez-template-blank" aria-hidden="true">
                  <Plus size={28} />
                </span>
              )}
              <strong>{tile.name}</strong>
              <p>{tile.summary}</p>
              <button
                type="button"
                className="black"
                onClick={() => choose(template)}
                onFocus={(e) =>
                  e.currentTarget.parentElement?.scrollIntoView({
                    block: "nearest",
                    inline: "center",
                  })
                }
              >
                Choisir {tile.name}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="ez-template-dots" aria-hidden="true">
        {tiles.map((template, index) => (
          <i
            key={template?.id ?? BLANK_TILE.id}
            className={index === shown ? "on" : undefined}
          />
        ))}
      </div>
    </>
  );
}
