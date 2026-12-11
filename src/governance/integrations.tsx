import { useState, type InputHTMLAttributes, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import {
  WEB_SEARCH_PROVIDERS,
  type IntegrationConfigSource,
  type IntegrationsConfigView,
  type WebSearchProvider,
} from "../../server/src/integrations-config-protocol";
import type { Port } from "../port";
import {
  ConfigForm,
  ENV_LOCK,
  SourceBadge,
  VaultNotice,
  field,
  takeSecret,
  timeoutOf,
  useRemote,
} from "./config-kit";
import { checkPodmanConfig, fetchIntegrationsConfig } from "./integrations-api";

type CardProps = {
  view: IntegrationsConfigView;
  onView(view: IntegrationsConfigView): void;
};

const SEARCH_LABELS: Record<WebSearchProvider, string> = {
  searxng: "SearXNG",
  brave: "Brave Search",
  tavily: "Tavily",
};

/**
 * Honcho, the web search, Podman and the phone connection, configured from the PC without a restart. Keys are typed
 * in password fields emptied as soon as they are sent; no reply ever returns one.
 */
export function Integrations({ port }: { port: Port }) {
  const remote = useRemote(fetchIntegrationsConfig, port.view.rev);
  const view = remote.data;
  return (
    <>
      <p className="ez-gov-lead">
        Chaque intégration s’active ici, sans redémarrer EzraBot. Une valeur
        réglée par une variable d’environnement du serveur reste prioritaire et
        ne se change pas depuis cette page. Les clés ne sont jamais réaffichées.
      </p>
      {remote.error && (
        <p className="notice" role="alert">
          {remote.error}
        </p>
      )}
      {view && <VaultNotice persistent={view.vaultPersistent} />}
      {!view ? (
        !remote.error && (
          <p className="ez-gov-empty">Lecture des intégrations…</p>
        )
      ) : (
        <div className="ez-gov-grid">
          <HonchoCard view={view} onView={remote.set} />
          <WebSearchCard view={view} onView={remote.set} />
          <PodmanCard view={view} onView={remote.set} />
          <MobileCard view={view} onView={remote.set} />
        </div>
      )}
    </>
  );
}

function Card({
  title,
  status,
  on,
  source,
  hint,
  children,
}: {
  title: string;
  status: string;
  on: boolean;
  source: IntegrationConfigSource | null;
  hint: string;
  children: ReactNode;
}) {
  return (
    <article className="ez-gov-card" aria-label={title}>
      <h3>
        {title} <span className={on ? "badge running" : "badge"}>{status}</span>{" "}
        <SourceBadge source={source} />
      </h3>
      <p className="ez-gov-hint">{hint}</p>
      {children}
    </article>
  );
}

function Input({
  label,
  name,
  ...props
}: { label: string; name: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="ez-gov-hint ez-gov-field">
      {label}
      <input
        name={name}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        {...props}
      />
    </label>
  );
}

const Timeout = ({ value }: { value: number | undefined }) => (
  <Input
    label="Délai en millisecondes (facultatif)"
    name="timeoutMs"
    type="number"
    min={1}
    max={120000}
    step={1}
    defaultValue={value ?? ""}
  />
);

function HonchoCard({ view, onView }: CardProps) {
  const honcho = view.honcho;
  return (
    <Card
      title="Mémoire longue (Honcho)"
      status={honcho.configured ? "Activée" : "Non configurée"}
      on={honcho.configured}
      source={honcho.source}
      hint="Les Bots retiennent ce que vous leur confiez d’une conversation à l’autre, avec votre accord pour chaque Bot."
    >
      <ConfigForm
        label="Configurer Honcho"
        locked={honcho.source === "env" ? ENV_LOCK : null}
        submit={honcho.configured ? "Mettre à jour" : "Enregistrer"}
        done={honcho.configured ? "Honcho mis à jour." : "Honcho activé."}
        removal={
          honcho.configured
            ? {
                input: { section: "honcho" },
                label: "Retirer Honcho",
                done: "Honcho retiré.",
                warning:
                  "Les Bots ne liront plus et n’écriront plus leur mémoire longue jusqu’à une nouvelle configuration. Rien n’est effacé chez Honcho.",
              }
            : null
        }
        build={(form) => {
          const apiKey = takeSecret(form, "apiKey");
          return {
            section: "honcho",
            baseUrl: field(form, "baseUrl"),
            workspacePrefix: field(form, "workspacePrefix"),
            ...(apiKey ? { apiKey } : {}),
            ...timeoutOf(form),
          };
        }}
        onView={onView}
      >
        <Input
          label="Adresse HTTPS du service"
          name="baseUrl"
          inputMode="url"
          required
          maxLength={2048}
          placeholder="https://api.honcho.dev"
          defaultValue={honcho.baseUrl ?? ""}
        />
        <Input
          label="Préfixe d’espace de travail"
          name="workspacePrefix"
          required
          maxLength={40}
          pattern="[a-zA-Z0-9_\-]{1,40}"
          placeholder="ezrabot"
          defaultValue={honcho.workspacePrefix ?? ""}
        />
        <Timeout value={honcho.timeoutMs} />
        <Input
          label={
            honcho.configured ? "Nouvelle clé API (facultatif)" : "Clé API"
          }
          name="apiKey"
          type="password"
          required={!honcho.configured}
          maxLength={1024}
        />
      </ConfigForm>
    </Card>
  );
}

function WebSearchCard({ view, onView }: CardProps) {
  const search = view.webSearch;
  const [provider, setProvider] = useState<WebSearchProvider>(
    search.provider ?? "searxng",
  );
  const same = search.configured && search.provider === provider;
  return (
    <Card
      title="Recherche web"
      status={
        search.configured && search.provider
          ? `Active : ${SEARCH_LABELS[search.provider]}`
          : "Non configurée"
      }
      on={search.configured}
      source={search.source}
      hint="Les Bots lisent les résultats d’un moteur de recherche. Chaque recherche compte dans un budget du jour."
    >
      <ConfigForm
        label="Configurer la recherche web"
        locked={search.source === "env" ? ENV_LOCK : null}
        submit={search.configured ? "Mettre à jour" : "Enregistrer"}
        done={
          search.configured
            ? "Recherche web mise à jour."
            : "Recherche web activée."
        }
        removal={
          search.configured
            ? {
                input: { section: "webSearch" },
                label: "Retirer la recherche web",
                done: "Recherche web retirée.",
                warning:
                  "Les Bots ne pourront plus chercher sur le web jusqu’à une nouvelle configuration.",
              }
            : null
        }
        build={(form) => {
          if (provider === "searxng") {
            const local = (
              form.elements.namedItem("local") as HTMLInputElement | null
            )?.checked;
            return {
              section: "webSearch",
              provider,
              baseUrl: field(form, "baseUrl"),
              local: Boolean(local),
              ...timeoutOf(form),
            };
          }
          const apiKey = takeSecret(form, "apiKey");
          return {
            section: "webSearch",
            provider,
            ...(apiKey ? { apiKey } : {}),
            ...timeoutOf(form),
          };
        }}
        onView={onView}
      >
        <label className="ez-gov-hint ez-gov-field">
          Moteur
          <select
            name="provider"
            value={provider}
            onChange={(event) =>
              setProvider(
                WEB_SEARCH_PROVIDERS.find((p) => p === event.target.value) ??
                  "searxng",
              )
            }
          >
            {WEB_SEARCH_PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {SEARCH_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        {provider === "searxng" ? (
          <>
            <Input
              key="baseUrl"
              label="Adresse de l’instance SearXNG"
              name="baseUrl"
              inputMode="url"
              required
              maxLength={2048}
              placeholder="http://127.0.0.1:8888"
              defaultValue={search.baseUrl ?? ""}
            />
            <label className="ez-gov-check">
              <input
                name="local"
                type="checkbox"
                defaultChecked={search.local ?? false}
              />
              Instance locale (sur cet ordinateur)
            </label>
          </>
        ) : (
          <Input
            key="apiKey"
            label={same ? "Nouvelle clé API (facultatif)" : "Clé API"}
            name="apiKey"
            type="password"
            required={!same}
            maxLength={1024}
          />
        )}
        <Timeout value={same ? search.timeoutMs : undefined} />
      </ConfigForm>
    </Card>
  );
}

function PodmanCard({ view, onView }: CardProps) {
  const podman = view.podman;
  const [checking, setChecking] = useState(false),
    [error, setError] = useState("");
  return (
    <Card
      title="Podman (Navigateur isolé et bac à sable)"
      status={podman.configured ? "Configuré" : "Non configuré"}
      on={podman.configured}
      source={podman.source}
      hint="Le navigateur des Bots et le bac à sable des missions tournent dans des conteneurs Podman, isolés du reste du PC."
    >
      <p className="ez-gov-costs">
        <span
          className={podman.podmanAvailable ? "badge running" : "badge"}
          role="status"
        >
          {podman.podmanAvailable === null
            ? "Non vérifié"
            : podman.podmanAvailable
              ? "Podman disponible"
              : "Podman indisponible"}
        </span>
        <button
          type="button"
          className="outline"
          disabled={checking}
          onClick={() => {
            setChecking(true);
            setError("");
            checkPodmanConfig()
              .then(onView, (failure: unknown) =>
                setError(failure instanceof Error ? failure.message : "Échec."),
              )
              .finally(() => setChecking(false));
          }}
        >
          <RefreshCw size={14} aria-hidden="true" /> Vérifier Podman
        </button>
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <ConfigForm
        label="Configurer Podman"
        locked={podman.source === "env" ? ENV_LOCK : null}
        submit={podman.configured ? "Mettre à jour" : "Enregistrer"}
        done={podman.configured ? "Podman mis à jour." : "Podman configuré."}
        removal={
          podman.configured
            ? {
                input: { section: "podman" },
                label: "Retirer Podman",
                done: "Réglages Podman retirés.",
                warning:
                  "Le navigateur isolé s’arrête tout de suite. Le bac à sable des missions s’arrête au prochain démarrage.",
              }
            : null
        }
        build={(form) => {
          const optional = (
            name: "browserImage" | "sandboxImage" | "podmanBin",
          ) => {
            const value = field(form, name);
            return value ? { [name]: value } : {};
          };
          return {
            section: "podman",
            ...optional("browserImage"),
            ...optional("sandboxImage"),
            ...optional("podmanBin"),
          };
        }}
        onView={onView}
      >
        <Input
          label="Image du navigateur"
          name="browserImage"
          maxLength={512}
          placeholder="localhost/ezrabot-browser:latest"
          defaultValue={podman.browserImage ?? ""}
        />
        <Input
          label="Image du bac à sable"
          name="sandboxImage"
          maxLength={512}
          placeholder="localhost/ezrabot-sandbox:latest"
          defaultValue={podman.sandboxImage ?? ""}
        />
        <Input
          label="Binaire Podman (facultatif)"
          name="podmanBin"
          maxLength={4096}
          placeholder="/usr/bin/podman"
          defaultValue={podman.podmanBin ?? ""}
        />
        <p className="ez-gov-hint">
          L’image du navigateur s’applique tout de suite. L’image du bac à sable
          s’applique au prochain démarrage d’EzraBot.
        </p>
      </ConfigForm>
    </Card>
  );
}

function MobileCard({ view, onView }: CardProps) {
  const mobile = view.mobile;
  return (
    <Card
      title="Connexion téléphone (HTTPS / Tailscale)"
      status={
        mobile.running
          ? "En marche"
          : mobile.configured
            ? "Arrêtée"
            : "Non configurée"
      }
      on={mobile.running}
      source={mobile.source}
      hint="Le téléphone joint ce PC par une adresse HTTPS privée, par exemple celle de Tailscale, avec un certificat qu’il approuve."
    >
      {mobile.lastError && (
        <p className="notice" role="alert">
          Dernière erreur : {mobile.lastError}
        </p>
      )}
      <ConfigForm
        label="Configurer la connexion téléphone"
        locked={mobile.source === "env" ? ENV_LOCK : null}
        submit={mobile.configured ? "Mettre à jour" : "Enregistrer"}
        done={
          mobile.configured
            ? "Connexion téléphone mise à jour."
            : "Connexion téléphone démarrée."
        }
        removal={
          mobile.configured
            ? {
                input: { section: "mobile" },
                label: "Retirer la connexion",
                done: "Connexion téléphone retirée.",
                warning:
                  "Le serveur HTTPS du téléphone s’arrête tout de suite. Les téléphones associés le restent pour une prochaine configuration.",
              }
            : null
        }
        build={(form) => {
          const bind = field(form, "bind");
          const origins = field(form, "allowedOrigins")
            .split(/[\s,]+/)
            .filter(Boolean);
          return {
            section: "mobile",
            url: field(form, "url"),
            certPath: field(form, "certPath"),
            keyPath: field(form, "keyPath"),
            ...(bind ? { bind } : {}),
            ...(origins.length ? { allowedOrigins: origins } : {}),
          };
        }}
        onView={onView}
      >
        <Input
          label="Adresse HTTPS avec son port"
          name="url"
          inputMode="url"
          required
          maxLength={2048}
          placeholder="https://mon-pc.tailnet.ts.net:8443"
          defaultValue={mobile.url ?? ""}
        />
        <Input
          label="Certificat (chemin du fichier .crt ou .pem)"
          name="certPath"
          required
          maxLength={4096}
          defaultValue={mobile.certPath ?? ""}
        />
        <Input
          label="Clé du certificat (chemin du fichier .key)"
          name="keyPath"
          required
          maxLength={4096}
          defaultValue={mobile.keyPath ?? ""}
        />
        <Input
          label="Adresse d’écoute (facultatif)"
          name="bind"
          maxLength={256}
          placeholder="127.0.0.1"
          defaultValue={mobile.bind ?? ""}
        />
        <Input
          label="Origines web autorisées (facultatif, séparées par des virgules)"
          name="allowedOrigins"
          maxLength={4096}
          defaultValue={mobile.allowedOrigins.join(", ")}
        />
      </ConfigForm>
      {mobile.running && (
        <a className="outline" href="/devices">
          Ouvrir l’appairage téléphone
        </a>
      )}
    </Card>
  );
}
