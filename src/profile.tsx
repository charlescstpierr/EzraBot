import { useEffect, useRef, useState, type FormEvent } from "react";
import { UserRound } from "lucide-react";
import {
  IMAGE_MEDIA_TYPES,
  PROFILE_LIMITS,
  PROFILE_NAME_FORBIDDEN,
  type ImageMediaType,
} from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import { profilePhotoUrl, uid, uploadProfilePhoto } from "./api";
import type { CommandRunner } from "./port";

type SquarePhoto = { blob: Blob; mediaType: ImageMediaType; dataUrl: string };

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(Error("Cette image n’a pas pu être préparée.")),
      type,
      quality,
    ),
  );

const dataUrlOf = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(Error("Cette image n’a pas pu être lue."));
    reader.readAsDataURL(blob);
  });

/**
 * The centred square of the image, at most `clientTargetPx` on a side. WebP when the browser encodes it, PNG
 * otherwise, JPEG when either is over the server limit. The preview is a `data:` URL: the page's CSP refuses `blob:`.
 */
async function squarePhoto(file: File): Promise<SquarePhoto> {
  if (!IMAGE_MEDIA_TYPES.some((type) => type === file.type))
    throw Error("Formats acceptés : PNG, JPEG et WebP.");
  if (file.size > PROFILE_LIMITS.clientSelectBytes)
    throw Error(
      `Choisissez une image de ${PROFILE_LIMITS.clientSelectBytes / 1024 / 1024} Mio au plus.`,
    );
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw Error("Cette image est illisible.");
  }
  const side = Math.min(image.width, image.height);
  const target = Math.min(PROFILE_LIMITS.clientTargetPx, side);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = target;
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(
    image,
    (image.width - side) / 2,
    (image.height - side) / 2,
    side,
    side,
    0,
    0,
    target,
    target,
  );
  image.close();
  let blob = await encode(canvas, "image/webp", 0.9);
  if (blob.size > PROFILE_LIMITS.photoBytes) {
    // JPEG has no transparency: a white backdrop instead of black.
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, target, target);
    blob = await encode(canvas, "image/jpeg", 0.85);
  }
  const mediaType =
    blob.type === "image/webp" || blob.type === "image/jpeg"
      ? blob.type
      : "image/png";
  return { blob, mediaType, dataUrl: await dataUrlOf(blob) };
}

type Feedback = { tone: "ok" | "error"; text: string } | null;

/** The name and the photo of the person, on this PC only. The phone reads them and never changes them. */
export function ProfileSection({
  view,
  run,
  apply,
}: {
  view: PcView;
  run: CommandRunner["app"];
  apply(view: PcView): void;
}) {
  const { profile } = view;
  const [name, setName] = useState(profile.name ?? "");
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const input = useRef<HTMLInputElement>(null);
  const shown = preview ?? profilePhotoUrl(profile.photo);

  async function update(
    change: { name: string | null } | { removePhoto: true },
    done: string,
  ) {
    setBusy(true);
    const outcome = await run({
      type: "profile.update",
      requestId: uid(),
      ...change,
    });
    setBusy(false);
    if (outcome.kind === "accepted" && outcome.result.kind === "profile") {
      setFeedback({ tone: "ok", text: done });
      return outcome.result.profile;
    }
    setFeedback({
      tone: "error",
      text:
        outcome.kind === "accepted"
          ? "Réponse inattendue du service."
          : outcome.message,
    });
    return null;
  }

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (PROFILE_NAME_FORBIDDEN.test(name)) {
      setFeedback({
        tone: "error",
        text: "Le nom tient sur une ligne, sans caractère de contrôle.",
      });
      return;
    }
    const next = name.trim() || null;
    const saved = await update(
      { name: next },
      next
        ? `Nom enregistré : ${next}.`
        : "Nom effacé. Vos messages affichent « Vous ».",
    );
    if (saved) setName(saved.name ?? "");
  }

  async function choose(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setFeedback(null);
    try {
      const photo = await squarePhoto(file);
      setPreview(photo.dataUrl);
      const outcome = await uploadProfilePhoto(photo.blob, photo.mediaType);
      if (outcome.ok) {
        apply(outcome.view);
        setFeedback({ tone: "ok", text: "Photo enregistrée sur ce PC." });
      } else setFeedback({ tone: "error", text: outcome.message });
    } catch (error) {
      setFeedback({
        tone: "error",
        text:
          error instanceof Error
            ? error.message
            : "Cette image n’a pas pu être préparée.",
      });
    } finally {
      setPreview(null);
      setBusy(false);
    }
  }

  return (
    <section className="profile-section" aria-labelledby="profile-title">
      <h3 id="profile-title">Votre profil</h3>
      <div className="profile-row">
        <span className="profile-preview">
          {shown ? (
            <img
              src={shown}
              alt="Votre photo de profil"
              width={64}
              height={64}
            />
          ) : (
            <UserRound size={30} aria-hidden="true" />
          )}
        </span>
        <div className="profile-photo-actions">
          <button
            type="button"
            className="outline"
            disabled={busy}
            onClick={() => input.current?.click()}
          >
            {profile.photo ? "Remplacer la photo" : "Choisir une photo"}
          </button>
          {profile.photo && (
            <button
              type="button"
              className="outline"
              disabled={busy}
              onClick={() =>
                void update({ removePhoto: true }, "Photo retirée de ce PC.")
              }
            >
              Retirer la photo
            </button>
          )}
          <input
            ref={input}
            type="file"
            accept={IMAGE_MEDIA_TYPES.join(",")}
            aria-label="Photo de profil"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              void choose(file);
            }}
          />
        </div>
      </div>
      <form className="profile-name" onSubmit={(event) => void saveName(event)}>
        <label>
          Nom affiché
          <input
            value={name}
            maxLength={PROFILE_LIMITS.nameChars}
            placeholder="Vous"
            autoComplete="nickname"
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <button
          className="outline"
          disabled={busy || (name.trim() || null) === profile.name}
        >
          Enregistrer le nom
        </button>
      </form>
      {feedback && (
        <p
          className={`profile-feedback profile-feedback-${feedback.tone}`}
          role={feedback.tone === "error" ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      )}
      <small>
        Votre nom peut être transmis au moteur IA configuré pour personnaliser
        les réponses. Votre photo reste sur cet ordinateur (chargée en mémoire
        sur vos téléphones associés) et n’est jamais envoyée aux moteurs IA.
      </small>
    </section>
  );
}

/** Whether Bots may add inline visuals on their own. Explicit requests and saved visuals keep working either way. */
export function VisualPreferences({
  view,
  run,
}: {
  view: PcView;
  run: CommandRunner["app"];
}) {
  const saved = view.preferences.autoVisuals;
  const [shown, setShown] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);
  useEffect(() => setShown(saved), [saved]);

  async function toggle(next: boolean) {
    setShown(next);
    setBusy(true);
    setFeedback(null);
    const outcome = await run({
      type: "preferences.update",
      requestId: uid(),
      autoVisuals: next,
    });
    setBusy(false);
    if (outcome.kind === "accepted" && outcome.result.kind === "preferences") {
      setShown(outcome.result.preferences.autoVisuals);
      setFeedback({
        tone: "ok",
        text: outcome.result.preferences.autoVisuals
          ? "Visuels automatiques activés."
          : "Visuels automatiques désactivés.",
      });
      return;
    }
    setShown(!next);
    setFeedback({
      tone: "error",
      text:
        outcome.kind === "accepted"
          ? "Réponse inattendue du service."
          : outcome.message,
    });
  }

  return (
    <section className="profile-section" aria-labelledby="visuals-title">
      <h3 id="visuals-title">Visuels intégrés</h3>
      <label className="ez-visual-preference">
        <input
          type="checkbox"
          checked={shown}
          disabled={busy}
          onChange={(event) => void toggle(event.currentTarget.checked)}
        />
        Visuels automatiques
      </label>
      {feedback && (
        <p
          className={`profile-feedback profile-feedback-${feedback.tone}`}
          role={feedback.tone === "error" ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      )}
      <small>
        Désactivés, les Bots n’ajoutent plus de schéma ou de graphique de leur
        propre initiative. Les visuels déjà reçus restent affichés, et un Bot en
        dessine toujours un si vous le demandez.
      </small>
    </section>
  );
}
