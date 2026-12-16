import { useRef, type ReactNode } from "react";
import {
  File as DocumentFile,
  FileImage,
  FileText,
  LoaderCircle,
  X,
} from "lucide-react";
import type { FileView, RichMediaType } from "../../server/src/protocol";
import type { DraftFile } from "../../server/web/drafts";
import {
  ATTACHMENT_LIMITS,
  IMAGE_MEDIA_TYPES,
  LIMITS,
  RICH_MEDIA_TYPES,
} from "../protocol-lite";
import { attachmentUrl } from "../api";
import "./attachments.css";

/** A binary file of the composer: sent with the next message once the server has staged it. */
export type Staged = {
  key: string;
  name: string;
  size: number;
  mediaType: RichMediaType;
  /** A data: URL of an image. The page CSP allows data: images, not blob: ones. */
  preview: string | null;
  file: FileView | null;
};

const BY_EXTENSION: Record<string, RichMediaType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const BADGES: Record<RichMediaType, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "DOCX",
};
export const RICH_ACCEPT = [
  ...RICH_MEDIA_TYPES,
  ...Object.keys(BY_EXTENSION).map((extension) => `.${extension}`),
].join(",");

/** The declared type of a picked file, from the browser or else from its extension. Null: not a binary format Mino reads. */
export function richType(
  file: Pick<File, "name" | "type">,
): RichMediaType | null {
  const declared = RICH_MEDIA_TYPES.find((type) => type === file.type);
  if (declared) return declared;
  if (file.type && !file.type.startsWith("application/octet-stream"))
    return null;
  return BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? null;
}
export const isText = (file: Pick<File, "name" | "type">) =>
  file.type.startsWith("text/") ||
  /\.(txt|md|markdown|csv|json|html?|css|js|ts|tsx|jsx|xml|ya?ml|log)$/i.test(
    file.name,
  );

/** A file the composer joins under `name`: its own name, or its path inside a chosen folder. */
export type Picked<F = File> = { file: F; name: string };

export const FOLDER_LIMITS = { entries: 200, depth: 4, raw: 5000 } as const;

type FolderEntry = Pick<File, "name" | "size" | "type" | "webkitRelativePath">;
type FolderPick<F> =
  | { ok: true; files: Picked<F>[]; skipped: number }
  | { ok: false; message: string };

/**
 * Keeps the files of a chosen folder that Mino can read. Each one is named by its path inside that folder, never by a path of the computer.
 * Hidden entries and `node_modules` are skipped, as are formats Mino does not read. Everything else must fit, or nothing is joined.
 * A folder of more than `FOLDER_LIMITS.raw` entries, skipped ones included, is refused before any scan.
 */
export function pickFolder<F extends FolderEntry>(
  files: readonly F[],
  slotsLeft: number,
  bytesLeft: number,
): FolderPick<F> {
  if (files.length > FOLDER_LIMITS.raw)
    return {
      ok: false,
      message: `Ce dossier contient ${files.length} éléments, dossiers cachés et node_modules compris. Choisissez un dossier de ${FOLDER_LIMITS.raw} éléments au plus.`,
    };
  const entries = files.flatMap((file) => {
    const name = file.webkitRelativePath || file.name;
    const segments = name.split("/");
    const inside = file.webkitRelativePath ? segments.slice(1) : segments;
    return inside.some(
      (segment) => segment.startsWith(".") || segment === "node_modules",
    )
      ? []
      : [{ file, name, segments }];
  });
  if (entries.length > FOLDER_LIMITS.entries)
    return {
      ok: false,
      message: `Ce dossier contient ${entries.length} fichiers. Choisissez un dossier de ${FOLDER_LIMITS.entries} fichiers au plus.`,
    };
  const tooDeep = entries.find(
    ({ segments }) => segments.length - 2 > FOLDER_LIMITS.depth,
  );
  if (tooDeep)
    return {
      ok: false,
      message: `${tooDeep.name} est à plus de ${FOLDER_LIMITS.depth} niveaux sous le dossier choisi. Choisissez un dossier moins profond.`,
    };
  const unsafe = entries.find(
    ({ name, segments }) =>
      name.length > LIMITS.attachmentNameChars ||
      /[\x00-\x1f\x7f\\]/.test(name) ||
      segments.some((segment) => !segment),
  );
  if (unsafe)
    return {
      ok: false,
      message: `${unsafe.name.slice(0, LIMITS.attachmentNameChars)} : chemin trop long ou invalide. Il compte au plus ${LIMITS.attachmentNameChars} caractères.`,
    };
  const readable = entries.filter(({ file }) => richType(file) || isText(file));
  if (!readable.length)
    return {
      ok: false,
      message: "Ce dossier ne contient aucun fichier que Mino sait lire.",
    };
  if (readable.length > slotsLeft)
    return {
      ok: false,
      message: `Ce dossier contient ${readable.length} fichiers lisibles. Il reste ${Math.max(slotsLeft, 0)} place${slotsLeft > 1 ? "s" : ""} dans ce message.`,
    };
  const bytes = readable.reduce((sum, { file }) => sum + file.size, 0);
  if (bytes > bytesLeft)
    return {
      ok: false,
      message: `Ce dossier pèse ${size(bytes)}. Il reste ${size(Math.max(bytesLeft, 0))} pour les fichiers en attente.`,
    };
  return {
    ok: true,
    files: readable.map(({ file, name }) => ({ file, name })),
    skipped: files.length - readable.length,
  };
}

export const isImage = (type: RichMediaType) =>
  IMAGE_MEDIA_TYPES.some((image) => image === type);

export function readPreview(file: File): Promise<string | null> {
  if (file.size > ATTACHMENT_LIMITS.imageBytes) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Kio`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} Mio`;
}

function details(file: FileView): string[] {
  return [
    size(file.byteLength),
    ...(file.pageCount === null
      ? []
      : [`${file.pageCount} page${file.pageCount > 1 ? "s" : ""}`]),
    ...(file.truncated ? ["texte tronqué"] : []),
    ...(file.note ? [file.note] : []),
  ];
}

const TEXT_ICON = <FileText size={18} aria-hidden="true" />;
const IMAGE_ICON = <FileImage size={18} aria-hidden="true" />;
const DOCUMENT_ICON = <DocumentFile size={18} aria-hidden="true" />;
const LOADING_ICON = <LoaderCircle size={18} aria-hidden="true" />;
const REMOVE_ICON = <X size={16} aria-hidden="true" />;

/** What a file of the composer is now: read text in the draft, or bytes waiting on the server until a message takes them. */
function stagedState(staged: Staged, bound: boolean): string {
  return [
    BADGES[staged.mediaType],
    ...(staged.file
      ? [...details(staged.file), "temporaire"]
      : [size(staged.size), "dépôt en cours…"]),
    ...(bound ? ["lié à l’envoi en attente"] : []),
  ].join(" · ");
}

/** The icon of a temporary file: a spinner while it uploads, then its preview or the icon of its kind. */
function stagedIcon(staged: Staged): ReactNode {
  if (!staged.file) return LOADING_ICON;
  if (staged.preview) return <img src={staged.preview} alt="" />;
  return isImage(staged.mediaType) ? IMAGE_ICON : DOCUMENT_ICON;
}

/** One file of the composer: its icon, its name, what it is now, and the button that removes it. */
function AttachChip({
  name,
  icon,
  state,
  busy = false,
  disabled,
  onRemove,
}: {
  name: string;
  icon: ReactNode;
  state: string;
  busy?: boolean;
  disabled?: boolean;
  onRemove: () => void;
}) {
  return (
    <li className="ez-attach" aria-busy={busy}>
      <span className="ez-attach-icon">{icon}</span>
      <span className="ez-attach-label">
        <strong>{name}</strong>
        <small>{state}</small>
      </span>
      <button
        type="button"
        className="ez-attach-remove"
        aria-label={`Retirer ${name}`}
        title={`Retirer ${name}`}
        disabled={disabled}
        onClick={onRemove}
      >
        {REMOVE_ICON}
      </button>
    </li>
  );
}

/**
 * The files of the draft, before the send. Text files are read here and kept in the draft; other files are temporary uploads.
 * `held` names the uploads a pending send cites: removing one then could race that request. Others stay removable.
 * After a removal the focus goes to the next file's button, or back to the message when none is left.
 */
export function ComposerFiles({
  texts,
  staged,
  held,
  removeText,
  removeStaged,
  focusMessage,
}: {
  texts: readonly DraftFile[];
  staged: readonly Staged[];
  held: ReadonlySet<string>;
  removeText: (index: number) => void;
  removeStaged: (key: string) => void;
  focusMessage: () => void;
}) {
  const tray = useRef<HTMLDivElement>(null);
  if (!texts.length && !staged.length) return null;
  /** Called after a removal: focuses the button now at `position`, else the last one, else the message. */
  const refocus = (position: number) =>
    requestAnimationFrame(() => {
      const buttons = Array.from(
        tray.current?.querySelectorAll<HTMLButtonElement>(
          ".ez-attach-remove",
        ) ?? [],
      );
      const next =
        buttons.slice(position).find((button) => !button.disabled) ??
        buttons
          .slice(0, position)
          .reverse()
          .find((button) => !button.disabled);
      if (next) next.focus();
      else focusMessage();
    });
  return (
    <div className="ez-attach-tray" ref={tray}>
      {texts.length > 0 && (
        <ul className="ez-attach-list" aria-label="Fichiers texte joints">
          {texts.map((file, i) => (
            <AttachChip
              key={String(i)}
              name={file.name}
              icon={TEXT_ICON}
              state={`Texte · ${file.text.length.toLocaleString("fr-CA")} caractères`}
              onRemove={() => {
                removeText(i);
                refocus(i);
              }}
            />
          ))}
        </ul>
      )}
      {staged.length > 0 && (
        <ul className="ez-attach-list" aria-label="Fichiers joints">
          {staged.map((s, i) => {
            const bound = s.file !== null && held.has(s.file.id);
            return (
              <AttachChip
                key={s.key}
                name={s.name}
                icon={stagedIcon(s)}
                state={stagedState(s, bound)}
                busy={!s.file}
                disabled={bound}
                onRemove={() => {
                  removeStaged(s.key);
                  refocus(texts.length + i);
                }}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Each file is a download of the exact bytes kept by the server, never rendered inline. */
export function MessageFiles({ files }: { files: readonly FileView[] }) {
  if (!files.length) return null;
  return (
    <ul className="ez-chat-rich" aria-label="Fichiers de ce message">
      {files.map((file) => (
        <li key={file.id}>
          <span className="ez-chat-badge">{BADGES[file.mediaType]}</span>
          <span>
            <a href={attachmentUrl(file.id)} download={file.name}>
              {file.name}
            </a>
            <small>{details(file).join(" · ")}</small>
          </span>
        </li>
      ))}
    </ul>
  );
}
