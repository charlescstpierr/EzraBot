import { useEffect, useState } from "react";

/** Saves `data` as a file named `filename` through the browser's download. */
export function downloadFile(
  filename: string,
  data: BlobPart,
  mimeType: string,
) {
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [note, setNote] = useState<"" | "copied" | "refused">("");
  useEffect(() => {
    setNote("");
  }, [text]);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 2500);
    return () => clearTimeout(timer);
  }, [note]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setNote("copied");
    } catch {
      setNote("refused");
    }
  };
  return (
    <>
      <button type="button" className="ez-doc-btn" onClick={copy}>
        {label}
      </button>
      <span className="ez-doc-muted" role="status">
        {note === "copied"
          ? "Copié"
          : note === "refused"
            ? "Copie refusée par le navigateur. Sélectionnez le texte à la main."
            : ""}
      </span>
    </>
  );
}
