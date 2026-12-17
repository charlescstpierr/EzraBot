import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  BookOpen,
  FileText,
  MessageCircle,
  RotateCcw,
} from "lucide-react";
import { Mascot } from "./Mascot";
import "./ui/item.css";
import "./discovery-tour.css";

/**
 * Where the visit stands. The example choice exists only from the result on, so a result
 * can never show without an answer. Nothing here leaves the page: no command, no request.
 */
type Tour =
  | { at: "welcome" }
  | { at: "ask" }
  | { at: "decide" }
  | { at: "result"; allowed: boolean }
  | { at: "end"; allowed: boolean };

const STEPS = ["ask", "decide", "result"] as const;
const REQUEST = "Prépare-moi un guide de deux jours à Charlevoix.";

/** The optional visit of EzraBot, opened from Préférences. Every person, file and answer in it is an example. */
export function DiscoveryTour({
  onBack,
  onChat,
  hasChat,
  name,
}: {
  onBack: () => void;
  hasChat: boolean;
  onChat: () => void;
  /** The profile's name, to greet the person by it. */
  name?: string | null;
}) {
  const [tour, setTour] = useState<Tour>({ at: "welcome" });
  const heading = useRef<HTMLHeadingElement>(null);
  // Each screen replaces the last one: focus goes to its title, so keyboard and screen reader follow.
  useEffect(() => heading.current?.focus(), [tour]);
  const step = STEPS.indexOf(tour.at as (typeof STEPS)[number]);

  return (
    <div className="ez-tour">
      <button className="ez-tour-back" onClick={onBack}>
        <ArrowLeft size={15} aria-hidden="true" />
        Retour aux préférences
      </button>
      {step >= 0 && (
        <div className="ez-tour-progress">
          <span>
            Étape {step + 1} sur {STEPS.length}
          </span>
          <span className="ez-tour-example">Exemple fictif</span>
          <ol aria-hidden="true">
            {STEPS.map((s, i) => (
              <li key={s} className={i <= step ? "done" : undefined} />
            ))}
          </ol>
        </div>
      )}
      <div className="ez-tour-screen" key={tour.at}>
        {tour.at === "welcome" && (
          <Welcome
            heading={heading}
            setTour={setTour}
            name={name}
            onChat={hasChat ? onChat : undefined}
          />
        )}
        {tour.at === "ask" && <Ask heading={heading} setTour={setTour} />}
        {tour.at === "decide" && <Decide heading={heading} setTour={setTour} />}
        {tour.at === "result" && (
          <Result heading={heading} setTour={setTour} allowed={tour.allowed} />
        )}
        {tour.at === "end" && (
          <End
            heading={heading}
            setTour={setTour}
            allowed={tour.allowed}
            hasChat={hasChat}
            onChat={onChat}
          />
        )}
      </div>
    </div>
  );
}
type StepProps = {
  heading: React.RefObject<HTMLHeadingElement | null>;
  setTour: (next: Tour) => void;
};
function Welcome({
  heading,
  setTour,
  name,
  onChat,
}: StepProps & { name?: string | null; onChat?: () => void }) {
  return (
    <>
      <Mascot size={36} animated />
      <h2 ref={heading} tabIndex={-1}>
        {name ? `Bienvenue, ${name}` : "Bienvenue"}
      </h2>
      <p className="ez-tour-lead">
        Découvrez EzraBot en trois étapes, avec un exemple fictif. Rien n’est
        envoyé et votre brouillon reste dans le fil.
      </p>
      <Scene />
      <div className="ez-buttons ez-tour-start">
        {onChat && (
          <button className="black" onClick={onChat}>
            Essayer moi-même
          </button>
        )}
        <button
          className={onChat ? "outline" : "black"}
          onClick={() => setTour({ at: "ask" })}
        >
          Commencer la visite
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
      <p className="ez-tint ez-tour-note">
        Dans l’exemple, vous pourrez refuser la lecture des notes. Le résultat
        suit votre choix.
      </p>
    </>
  );
}
function Ask({ heading, setTour }: StepProps) {
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        Vous écrivez une demande
      </h2>
      <div className="ez-tour-chat" aria-label="Conversation d’exemple">
        <p className="ez-tour-mine">{REQUEST}</p>
        <div className="ez-tour-bot">
          <Mascot size={30} />
          <p>
            <b>Bot d’exemple</b>
            Je vous propose une mission&nbsp;: deux journées au bord du fleuve,
            en sept étapes.
          </p>
        </div>
      </div>
      <p className="ez-tour-lead">
        Le Bot répond dans le fil. Une mission avance dans <b>Missions</b>{" "}
        pendant que vous faites autre chose.
      </p>
      <div className="ez-tour-actions">
        <button className="black" onClick={() => setTour({ at: "decide" })}>
          Suivant
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}
function Decide({ heading, setTour }: StepProps) {
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        Le Bot demande votre accord
      </h2>
      <div className="ez-tour-ask">
        <b>
          <FileText size={16} aria-hidden="true" />
          Lire Notes.txt&nbsp;?
        </b>
        <p>«&nbsp;Une pause photo au belvédère des Éboulements.&nbsp;»</p>
        <small>Lecture seule, pour ce guide. Le fichier reste intact.</small>
      </div>
      <p className="ez-tour-lead">
        Dans EzraBot, ces questions arrivent dans <b>À votre tour</b>. Essayez
        l’un ou l’autre choix.
      </p>
      <div className="ez-tour-actions">
        <button
          className="outline"
          onClick={() => setTour({ at: "result", allowed: false })}
        >
          Refuser
        </button>
        <button
          className="outline"
          onClick={() => setTour({ at: "result", allowed: true })}
        >
          Autoriser une fois
        </button>
      </div>
    </>
  );
}
function Result({
  heading,
  setTour,
  allowed,
}: StepProps & { allowed: boolean }) {
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        Vérifiez le résultat
      </h2>
      <article className="ez-tour-result" data-allowed={allowed || undefined}>
        <Scene />
        <div>
          <span className="ez-tour-chip">
            {allowed ? "Avec vos notes" : "Sans vos notes"}
          </span>
          <h3>Deux jours à Charlevoix</h3>
          <p>
            <b>Samedi</b> · Baie-Saint-Paul, ses galeries et le quai.
          </p>
          <p>
            <b>Dimanche</b> ·{" "}
            {allowed
              ? "Route du Fleuve, pause photo au belvédère des Éboulements."
              : "Route du Fleuve jusqu’à La Malbaie."}
          </p>
          <small>
            {allowed
              ? "La pause photo vient de Notes.txt, lu une seule fois."
              : "Notes.txt n’a pas été lu. Le guide reste général."}
          </small>
        </div>
      </article>
      <p className="ez-tour-lead">
        Le résultat attend dans <b>Tous mes résultats</b>. Vous le relisez avant
        de le garder.
      </p>
      <div className="ez-tour-actions">
        <button className="outline" onClick={() => setTour({ at: "decide" })}>
          Changer mon choix
        </button>
        <button
          className="black"
          onClick={() => setTour({ at: "end", allowed })}
        >
          Terminer
        </button>
      </div>
    </>
  );
}
function End({
  heading,
  setTour,
  allowed,
  onChat,
  hasChat,
}: StepProps & { allowed: boolean } & {
  hasChat: boolean;
  onChat: () => void;
}) {
  return (
    <>
      <Mascot size={56} animated />
      <h2 ref={heading} tabIndex={-1}>
        À vous de jouer
      </h2>
      <p className="ez-tour-lead">
        Vous avez {allowed ? "autorisé" : "refusé"} la lecture dans l’exemple.
        Rien n’a été lu ni envoyé.
      </p>
      <ul className="ez-tour-recap">
        <li>
          <MessageCircle size={16} aria-hidden="true" />
          <span>
            Demander <small>Conversation</small>
          </span>
        </li>
        <li>
          <Bell size={16} aria-hidden="true" />
          <span>
            Décider <small>À votre tour</small>
          </span>
        </li>
        <li>
          <BookOpen size={16} aria-hidden="true" />
          <span>
            Vérifier <small>Tous mes résultats</small>
          </span>
        </li>
      </ul>
      <div className="ez-tour-actions">
        <button className="outline" onClick={() => setTour({ at: "welcome" })}>
          <RotateCcw size={15} aria-hidden="true" />
          Rejouer la visite
        </button>
        <button className="black" onClick={onChat}>
          {hasChat ? "Retour au fil" : "Fermer la visite"}
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

/** Charlevoix at sunset: a lighthouse by the river. Drawn for the example, with no real place data behind it. */
function Scene() {
  return (
    <svg
      className="ez-tour-scene"
      viewBox="0 0 680 178"
      role="img"
      aria-label="Illustration&nbsp;: un phare au bord du fleuve, à Charlevoix"
    >
      <defs>
        <linearGradient id="ez-tour-sky" x2="0" y2="1">
          <stop stopColor="#ffd9a0" />
          <stop offset="1" stopColor="#fff0cf" />
        </linearGradient>
      </defs>
      <path fill="url(#ez-tour-sky)" d="M0 0H680V178H0Z" />
      <circle cx="429" cy="76" r="51" fill="#ff9660" />
      <path
        d="M0 54Q100 1 170 43T300 72L345 61 448 102 572 55 680 56V135H0"
        fill="#e7a67d"
      />
      <path
        d="M0 44Q94 16 194 75L264 62 398 110 525 81 635 33 680 35V138H0"
        fill="#88a790"
      />
      <path d="M0 106H680V178H0" fill="#84bab1" />
      <path
        d="M0 59Q112 75 182 112L284 123H0M680 83L544 113 680 116"
        fill="#225e54"
      />
      <path
        d="M0 155L91 132 318 149 372 178H0M680 103L587 129 522 133 485 148 359 167 332 178H680"
        fill="#154b41"
      />
      <path
        fill="#fff5de"
        d="M521 132L530 62H546L556 132ZM558 107H597V126H558Z"
      />
      <path
        fill="#da5d38"
        d="M527 84H549L552 101H525ZM525 54L538 43 551 54ZM551 107L564 94H589L601 107Z"
      />
      <path d="M534 55H542V61H534Z" fill="#ffdd74" />
    </svg>
  );
}
