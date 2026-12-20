import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Plus, X } from "lucide-react";
import { Mascot } from "../Mascot";
import { CHARACTER_TEMPLATES, type CharacterTemplate } from "./templates";

/** The first tile: a Bot with nothing filled in. */
const BLANK_TILE = {
  id: "vierge",
  name: "Bot vierge",
  summary: "Tout est à définir.",
} as const;
const TILES: (CharacterTemplate | null)[] = [null, ...CHARACTER_TEMPLATES];

/** What leaves the form: the sheet closes, or the person goes back to the templates. */
type Leave = "close" | "back";

/**
 * « Nouveau Bot »: a sheet at the bottom of a phone, a dialog on a PC, mounted while it is open. It first shows the
 * templates as large tiles to scroll through; « Choisir » continues to the creation form in the same sheet. A form
 * the person has changed is never dropped without asking: Échap, « Fermer », a click beside the sheet and
 * « Changer de modèle » ask first.
 */
export function CreateSheet({
  close,
  form,
}: {
  /** Told once the sheet has closed. */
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
  const guard = useDraftGuard(dialog, chosen !== undefined, () => {
    setBack(chosen?.id ?? BLANK_TILE.id);
    setChosen(undefined);
  });
  // A click closes the sheet only when it both starts and ends on the backdrop: a text selection released outside
  // the sheet is not a click beside it.
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useStepFocus(dialog, chosen !== undefined, back);
  return (
    <dialog
      ref={dialog}
      className="ez-create-sheet"
      aria-labelledby={title}
      onCancel={guard.cancel}
      onClose={() => guard.closed(close)}
      onPointerDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnBackdrop.current)
          guard.request("close");
        downOnBackdrop.current = false;
      }}
    >
      <div className="ez-create-sheet-in" inert={guard.asking !== null}>
        <div className="ez-create-sheet-head">
          <span className="ez-create-sheet-grab" aria-hidden="true" />
          <SheetTop
            title={title}
            choosing={chosen === undefined}
            back={() => guard.request("back")}
            close={() => guard.request("close")}
          />
        </div>
        <div className="ez-create-sheet-body">
          {chosen === undefined ? (
            <TemplateTiles
              choose={(template) => {
                guard.clean();
                setChosen(template);
              }}
            />
          ) : (
            // A new template starts a new form. Any change in it makes a draft to keep.
            <div key={chosen?.id ?? BLANK_TILE.id} onChange={guard.touch}>
              {form(chosen)}
            </div>
          )}
        </div>
      </div>
      {guard.asking && (
        <Discard leave={guard.asking} stay={guard.stay} drop={guard.drop} />
      )}
    </dialog>
  );
}

/** A new step takes the focus: the first field of the form, or the tile the person came back to. */
function useStepFocus(
  dialog: RefObject<HTMLDialogElement | null>,
  inForm: boolean,
  back: string | null,
) {
  useEffect(() => {
    const sheet = dialog.current;
    if (!sheet?.open) return;
    if (inForm)
      sheet.querySelector<HTMLElement>(".ez-create-sheet-body input")?.focus();
    else if (back)
      sheet
        .querySelector<HTMLElement>(`[data-template="${back}"] button`)
        ?.focus();
  }, [dialog, inForm, back]);
}

/**
 * Keeps a changed form: leaving it asks first. `back` goes back to the templates; closing closes the dialog, and a
 * close the browser forces anyway (a second Échap) opens it again on the question.
 */
function useDraftGuard(
  dialog: RefObject<HTMLDialogElement | null>,
  inForm: boolean,
  back: () => void,
) {
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState<Leave | null>(null);
  // Set once the person chose to drop the draft, so the close that follows is not stopped.
  const leaving = useRef(false);
  // Where the focus was when the question came, to give it back on « Continuer la saisie ».
  const before = useRef<HTMLElement | null>(null);
  const holds = dirty && inForm;
  function leave(how: Leave) {
    setAsking(null);
    if (how === "back") {
      setDirty(false);
      return back();
    }
    leaving.current = true;
    // The dialog closes itself first, so the browser gives the focus back to its opener.
    dialog.current?.close();
  }
  function request(how: Leave) {
    if (!holds) return leave(how);
    const active = document.activeElement;
    before.current = active instanceof HTMLElement ? active : null;
    setAsking(how);
  }
  function stay() {
    setAsking(null);
    requestAnimationFrame(() => before.current?.focus());
  }
  return {
    asking,
    request,
    stay,
    drop: () => asking && leave(asking),
    touch: () => setDirty(true),
    clean: () => setDirty(false),
    /** Échap, also in a field: ask before a draft is dropped. */
    cancel: (e: SyntheticEvent) => {
      e.preventDefault();
      if (asking) stay();
      else request("close");
    },
    closed: (close: () => void) => {
      if (leaving.current || !holds) return close();
      dialog.current?.showModal();
      setAsking("close");
    },
  };
}

/** The question before a draft is dropped. « Continuer la saisie » has the focus, so Entrée keeps the draft. */
function Discard({
  leave,
  stay,
  drop,
}: {
  leave: Leave;
  stay: () => void;
  drop: () => void;
}) {
  const base = useId();
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <div className="ez-create-sheet-ask">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${base}-title`}
        aria-describedby={`${base}-text`}
      >
        <h3 id={`${base}-title`}>Jeter ce brouillon ?</h3>
        <p id={`${base}-text`}>
          {leave === "close"
            ? "Le Bot n’est pas créé. Ce que vous avez écrit sera perdu."
            : "Un autre modèle remplit le formulaire à nouveau. Ce que vous avez écrit sera perdu."}
        </p>
        <div className="ez-create-sheet-ask-actions">
          <button ref={keep} type="button" className="black" onClick={stay}>
            Continuer la saisie
          </button>
          <button type="button" className="outline danger" onClick={drop}>
            Jeter le brouillon
          </button>
        </div>
      </div>
    </div>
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

/** The tile nearest to the middle of the strip. */
function centered(strip: HTMLElement): number {
  const middle = strip.scrollLeft + strip.clientWidth / 2;
  let best = 0;
  let gap = Infinity;
  [...strip.children].forEach((child, index) => {
    const tile = child as HTMLElement;
    const distance = Math.abs(tile.offsetLeft + tile.offsetWidth / 2 - middle);
    if (distance < gap) {
      gap = distance;
      best = index;
    }
  });
  return best;
}

/**
 * The templates, one large tile at a time. A finger or a wheel scrolls them; « Modèle précédent », « Modèle
 * suivant » and the dots reach each of them with a mouse or a keyboard.
 */
function TemplateTiles({
  choose,
}: {
  choose: (template: CharacterTemplate | null) => void;
}) {
  const strip = useRef<HTMLUListElement>(null);
  const [shown, setShown] = useState(0);
  function show(index: number) {
    const tile = strip.current?.children[index];
    if (!(tile instanceof HTMLElement) || !strip.current) return;
    setShown(index);
    strip.current.scrollTo({
      left:
        tile.offsetLeft - (strip.current.clientWidth - tile.offsetWidth) / 2,
      behavior: "smooth",
    });
  }
  return (
    <>
      <ul
        ref={strip}
        className="ez-template-tiles"
        aria-label="Modèles"
        onScroll={(e) => setShown(centered(e.currentTarget))}
      >
        {TILES.map((template) => {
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
      <TemplateNav shown={shown} show={show} />
    </>
  );
}

/** « Modèle précédent », a dot per template, « Modèle suivant ». The buttons at the ends are disabled. */
function TemplateNav({
  shown,
  show,
}: {
  shown: number;
  show: (index: number) => void;
}) {
  const last = TILES.length - 1;
  return (
    <div className="ez-template-nav">
      <button
        type="button"
        className="ez-create-sheet-round"
        aria-label="Modèle précédent"
        title="Modèle précédent"
        disabled={shown === 0}
        onClick={() => show(shown - 1)}
      >
        <ChevronLeft size={18} aria-hidden="true" />
      </button>
      <div className="ez-template-dots">
        {TILES.map((template, index) => {
          const name = (template ?? BLANK_TILE).name;
          return (
            <button
              key={template?.id ?? BLANK_TILE.id}
              type="button"
              aria-label={`Voir ${name}`}
              aria-current={index === shown ? "true" : undefined}
              className={index === shown ? "on" : undefined}
              onClick={() => show(index)}
            />
          );
        })}
      </div>
      <button
        type="button"
        className="ez-create-sheet-round"
        aria-label="Modèle suivant"
        title="Modèle suivant"
        disabled={shown === last}
        onClick={() => show(shown + 1)}
      >
        <ChevronRight size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
