import { Check } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { VersionView, WorkView } from "../../server/src/protocol";
import type { Port } from "../port";
import { currentVersion } from "./model";

export const publishedIds = (port: Port, work: WorkView) =>
  new Set(
    port.view.carnet
      .filter((publication) => publication.workId === work.id)
      .map((publication) => publication.versionId),
  );

/** One chip per saved version, newest first. The route stays the only record of the shown version. */
export function VersionPicker({
  port,
  work,
  shown,
}: {
  port: Port;
  work: WorkView;
  shown: VersionView | undefined;
}) {
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const row = list.current;
    const chip = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!row || !chip) return;
    const end = chip.offsetLeft + chip.offsetWidth;
    if (
      chip.offsetLeft < row.scrollLeft ||
      end > row.scrollLeft + row.clientWidth
    )
      row.scrollLeft = chip.offsetLeft - 4;
  }, [shown?.id]);
  if (work.versions.length < 2) return null;
  const current = currentVersion(work);
  const published = publishedIds(port, work);
  return (
    <ol ref={list} className="ez-doc-picker" aria-label="Versions">
      {[...work.versions].reverse().map((version) => (
        <li key={version.id}>
          <button
            type="button"
            aria-current={version.id === shown?.id ? "true" : undefined}
            onClick={() =>
              port.go({
                page: "document",
                workId: work.id,
                ...(version.id === current?.id
                  ? {}
                  : { versionId: version.id }),
              })
            }
          >
            Version {version.n}
            {version.id === current?.id && (
              <span className="ez-doc-tag"> actuelle</span>
            )}
            {published.has(version.id) && (
              <span className="ez-doc-tag" data-tag="published">
                <Check size={12} strokeWidth={2.5} aria-hidden="true" /> publiée
              </span>
            )}
          </button>
        </li>
      ))}
    </ol>
  );
}
