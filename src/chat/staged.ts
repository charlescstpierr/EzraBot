import { useCallback, useSyncExternalStore } from "react";
import type { FileView } from "../../server/src/protocol";
import { RICH_MEDIA_TYPES } from "../protocol-lite";
import type { Staged } from "./files";

/**
 * The binary files of each composer, by `mimobot:{space}:{bot}:files:{thread}`.
 * It outlives the composer, so an upload that ends after a thread switch lands in its own thread.
 * Only the server metadata of staged files is saved: no image preview, so a reload keeps the chips and storage stays small.
 */
const memory = new Map<string, readonly Staged[]>();
const watchers = new Map<string, Set<() => void>>();

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
const isFileView = (v: unknown): v is FileView =>
  record(v) &&
  typeof v.id === "string" &&
  /^[A-Za-z0-9_-]{1,80}$/.test(v.id) &&
  typeof v.name === "string" &&
  RICH_MEDIA_TYPES.some((type) => type === v.mediaType) &&
  typeof v.byteLength === "number" &&
  typeof v.sha256 === "string" &&
  (v.pageCount === null || typeof v.pageCount === "number") &&
  typeof v.truncated === "boolean" &&
  typeof v.chars === "number" &&
  (v.note === null || typeof v.note === "string");

function restore(key: string): readonly Staged[] {
  let saved: unknown = null;
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(saved)) return [];
  return saved.filter(isFileView).map((file) => ({
    key: file.id,
    name: file.name,
    size: file.byteLength,
    mediaType: file.mediaType,
    preview: null,
    file,
  }));
}

function save(key: string, staged: readonly Staged[]) {
  const files = staged.flatMap((s) =>
    s.file
      ? [
          {
            id: s.file.id,
            name: s.file.name,
            mediaType: s.file.mediaType,
            byteLength: s.file.byteLength,
            sha256: s.file.sha256,
            pageCount: s.file.pageCount,
            truncated: s.file.truncated,
            chars: s.file.chars,
            note: s.file.note,
          },
        ]
      : [],
  );
  try {
    if (files.length) localStorage.setItem(key, JSON.stringify(files));
    else localStorage.removeItem(key);
  } catch {
    // Storage full or blocked: the chips stay for this page only.
  }
}

export function readStaged(key: string): readonly Staged[] {
  let staged = memory.get(key);
  if (!staged) {
    staged = restore(key);
    memory.set(key, staged);
  }
  return staged;
}

export function updateStaged(
  key: string,
  change: (all: readonly Staged[]) => readonly Staged[],
) {
  const next = change(readStaged(key));
  memory.set(key, next);
  save(key, next);
  watchers.get(key)?.forEach((notify) => notify());
}

/**
 * Removes the staged files of every key that starts with `prefix`, here and in storage.
 * Returns the server ids of those files, from storage and from this page's memory, which holds them alone when storage was full.
 */
export function forgetStaged(prefix: string): string[] {
  const ids = new Set<string>();
  for (const [key, staged] of memory)
    if (key.startsWith(prefix)) {
      for (const s of staged) if (s.file) ids.add(s.file.id);
      memory.delete(key);
    }
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) =>
      localStorage.key(i),
    );
    for (const key of keys)
      if (key?.startsWith(prefix)) {
        for (const s of restore(key)) if (s.file) ids.add(s.file.id);
        localStorage.removeItem(key);
      }
  } catch {
    // Nothing more to remove.
  }
  return [...ids];
}

export function useStaged(key: string): readonly Staged[] {
  const subscribe = useCallback(
    (notify: () => void) => {
      const set = watchers.get(key) ?? new Set();
      set.add(notify);
      watchers.set(key, set);
      return () => {
        set.delete(notify);
      };
    },
    [key],
  );
  return useSyncExternalStore(subscribe, () => readStaged(key));
}
