import { useEffect, useState } from "react";
import { Check, FilePlus2, Undo2 } from "lucide-react";
import {
  approveSkill,
  createSkillDraft,
  fetchSkill,
  fetchSkills,
  revokeSkill,
  type SkillReview,
  type SkillState,
  type SkillStatus,
} from "../api";

const STATUS: Record<SkillStatus, { label: string; badge: string }> = {
  draft: { label: "Brouillon", badge: "" },
  approved: { label: "Approuvée", badge: "running" },
  tampered: { label: "Modifiée depuis l’approbation", badge: "failed" },
  revoked: { label: "Révoquée", badge: "failed" },
  invalid: { label: "Invalide", badge: "failed" },
  missing: { label: "Fichier absent", badge: "failed" },
};

const TEMPLATE = `---
name: Ma procédure
description: Ce que la procédure fait, en une phrase.
version: 1.0.0
allowedTools: []
---
1. Première étape.
2. Deuxième étape.
`;

const TEXT_BOX = {
  border: "1px solid var(--ez-border)",
  borderRadius: 9,
  padding: 12,
  background: "var(--ez-surface-subtle)",
  fontFamily: "ui-monospace, monospace",
  fontSize: 12,
  lineHeight: 1.6,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
} as const;

/** A skill can be revoked while its approval stands, also when its file changed since. */
const revocable = (state: SkillState) =>
  state.approval !== null && state.approval.revokedAt === null;

/** Approved `SKILL.md` procedures: read, drafted, approved for the exact text read, and revoked, all on the PC. */
export function Skills() {
  const [skills, setSkills] = useState<SkillState[] | null>(null);
  const [review, setReview] = useState<SkillReview | null>(null);
  const [tools, setTools] = useState<string[]>([]);
  const [slug, setSlug] = useState("");
  const [text, setText] = useState(TEMPLATE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  async function refresh(open?: string) {
    setSkills(await fetchSkills());
    if (open === undefined) return;
    const next = await fetchSkill(open);
    setReview(next);
    // An active approval shows the tools it kept; anything else starts from every tool the file declares.
    setTools(
      next.status === "approved" && next.approval
        ? next.approval.allowedTools
        : (next.skill?.allowedTools ?? []),
    );
  }
  useEffect(() => {
    refresh().catch((failure: unknown) =>
      setError(failure instanceof Error ? failure.message : "Échec."),
    );
  }, []);

  async function act(work: () => Promise<string>) {
    setBusy(true);
    setError("");
    setSaved("");
    try {
      setSaved(await work());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="ez-gov-card" aria-label="Compétences confirmées">
      <h3>Compétences confirmées</h3>
      <p className="ez-gov-lead">
        Une compétence est une procédure écrite dans un fichier SKILL.md. Le
        chat la suit seulement après votre approbation, pour la version exacte
        que vous avez relue. Elle n’accorde aucun outil ni aucun droit et ne
        remplace pas la mémoire Honcho. Une modification du fichier ou une
        révocation la retire dès le message suivant.
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="notice" role="status">
          {saved}
        </p>
      )}
      {skills && !skills.length ? (
        <p className="ez-gov-empty">Aucune compétence pour le moment.</p>
      ) : (
        <div className="ez-gov-scroll">
          <table className="ez-gov-table" aria-label="Compétences">
            <thead>
              <tr>
                <th>Dossier</th>
                <th>État</th>
                <th>Empreinte approuvée</th>
                <th>
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {(skills ?? []).map((skill) => (
                <tr key={skill.slug}>
                  <td>
                    <code>{skill.slug}</code>
                  </td>
                  <td>
                    <span className={`badge ${STATUS[skill.status].badge}`}>
                      {STATUS[skill.status].label}
                    </span>
                    {skill.reason && skill.status !== "draft" && (
                      <div className="ez-gov-hint">{skill.reason}</div>
                    )}
                  </td>
                  <td>
                    {skill.approval ? (
                      <code>{skill.approval.sha256.slice(0, 12)}…</code>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    <button
                      className="outline"
                      disabled={busy}
                      aria-label={`Relire ${skill.slug}`}
                      onClick={() =>
                        void act(async () => {
                          await refresh(skill.slug);
                          return "";
                        })
                      }
                    >
                      Relire
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {review && (
        <section aria-label={`Relecture de ${review.slug}`}>
          <h2>Relecture : {review.slug}</h2>
          <p className="ez-gov-lead">
            État : {STATUS[review.status].label}.
            {review.status === "approved" &&
              " Cette version est active dans le chat."}
          </p>
          {review.skill && review.text !== null ? (
            <>
              <p className="ez-gov-lead">
                <strong>{review.skill.name}</strong>, version{" "}
                {review.skill.version}. {review.skill.description}
              </p>
              <pre aria-label="Texte complet de SKILL.md" style={TEXT_BOX}>
                {review.text}
              </pre>
              <p className="ez-gov-hint">
                SHA-256 relu : <code>{review.skill.sha256}</code>
              </p>
              <fieldset
                className="ez-gov-form"
                disabled={busy || review.status === "approved"}
              >
                <legend className="ez-gov-hint">
                  Outils que la procédure peut nommer. Ils restent soumis à
                  leurs propres approbations.
                </legend>
                {review.skill.allowedTools.length ? (
                  review.skill.allowedTools.map((tool) => (
                    <label key={tool} style={{ flexDirection: "row" }}>
                      <input
                        type="checkbox"
                        checked={tools.includes(tool)}
                        onChange={(e) =>
                          setTools((current) =>
                            e.target.checked
                              ? [...current, tool]
                              : current.filter((name) => name !== tool),
                          )
                        }
                      />
                      <code>{tool}</code>
                    </label>
                  ))
                ) : (
                  <p className="ez-gov-hint">Aucun outil déclaré.</p>
                )}
              </fieldset>
              {review.status !== "approved" && (
                <button
                  className="black"
                  disabled={busy}
                  onClick={() => {
                    const reviewed = review.skill;
                    if (!reviewed) return;
                    void act(async () => {
                      await approveSkill(review.slug, tools, reviewed.sha256);
                      await refresh(review.slug);
                      return `Compétence approuvée : ${review.slug}, empreinte ${reviewed.sha256.slice(0, 12)}…`;
                    });
                  }}
                >
                  Approuver cette version
                  <Check size={16} />
                </button>
              )}
            </>
          ) : (
            <p className="ez-gov-hint">
              Ce fichier ne peut pas être relu : {review.reason}
            </p>
          )}
          {revocable(review) && (
            <button
              className="outline"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await revokeSkill(review.slug);
                  await refresh(review.slug);
                  return `Compétence révoquée : ${review.slug}.`;
                })
              }
            >
              Révoquer
              <Undo2 size={14} />
            </button>
          )}
        </section>
      )}

      <form
        className="ez-gov-form"
        aria-label="Nouveau brouillon de compétence"
        onSubmit={(e) => {
          e.preventDefault();
          const name = slug;
          void act(async () => {
            await createSkillDraft(name, text);
            await refresh(name);
            setSlug("");
            setText(TEMPLATE);
            return `Brouillon créé : ${name}. Relisez-le avant de l’approuver.`;
          });
        }}
      >
        <h2>Nouveau brouillon</h2>
        <fieldset disabled={busy}>
          <label>
            Nom du dossier
            <input
              required
              value={slug}
              placeholder="revue-de-ticket"
              onChange={(e) => setSlug(e.target.value.trim().toLowerCase())}
            />
          </label>
          <label style={{ flexBasis: "100%" }}>
            Contenu de SKILL.md
            <textarea
              required
              rows={12}
              value={text}
              style={TEXT_BOX}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <button className="black" disabled={!slug || !text.trim()}>
            Créer le brouillon
            <FilePlus2 size={16} />
          </button>
        </fieldset>
        <p className="ez-gov-hint">
          Un brouillon n’est jamais utilisé avant son approbation. Minuscules,
          chiffres et tirets pour le nom du dossier.
        </p>
      </form>
    </article>
  );
}
