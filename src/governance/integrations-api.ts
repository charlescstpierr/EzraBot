import {
  DesktopSettingsReplySchema,
  IntegrationsConfigReplySchema,
  type DesktopSettingsPatch,
  type DesktopSettingsView,
  type IntegrationRemoveInput,
  type IntegrationSaveInput,
  type IntegrationsConfigView,
} from "../../server/src/integrations-config-protocol";
import { csrfToken } from "../api";

/**
 * `/api/integrations/config*` and `/api/desktop/*`. Only the secondary pages import this module, so neither the schemas
 * nor these calls reach the chat's bundle. A secret leaves only in the body of a save; no reply ever contains one.
 */
type Reply<T> = {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
};

async function request<T>(
  schema: Reply<T>,
  url: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      cache: "no-store",
      headers: {
        "x-mino-csrf": csrfToken(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error("Connexion interrompue. Rien n’a été modifié.");
  }
  const data: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  const message =
    data && typeof data === "object" && "message" in data ? data.message : null;
  throw Error(
    typeof message === "string"
      ? message
      : `Service indisponible (${response.status}).`,
  );
}

async function integrations(
  url: string,
  body?: object,
  signal?: AbortSignal,
): Promise<IntegrationsConfigView> {
  const { ok: _ok, ...view } = await request(
    IntegrationsConfigReplySchema,
    url,
    body,
    signal,
  );
  return view;
}

async function desktop(
  body?: DesktopSettingsPatch,
  signal?: AbortSignal,
): Promise<DesktopSettingsView> {
  const { ok: _ok, ...view } = await request(
    DesktopSettingsReplySchema,
    "/api/desktop/settings",
    body,
    signal,
  );
  return view;
}

const OK: Reply<true> = {
  safeParse: (data) =>
    data && typeof data === "object" && "ok" in data && data.ok === true
      ? { success: true, data: true }
      : { success: false },
};

export const fetchIntegrationsConfig = (signal?: AbortSignal) =>
  integrations("/api/integrations/config", undefined, signal);
export const saveIntegrationConfig = (input: IntegrationSaveInput) =>
  integrations("/api/integrations/config", input);
export const removeIntegrationConfig = (input: IntegrationRemoveInput) =>
  integrations("/api/integrations/config/remove", input);
export const checkPodmanConfig = () =>
  integrations("/api/integrations/config/podman/check", {});

export const fetchDesktopSettings = (signal?: AbortSignal) =>
  desktop(undefined, signal);
export const saveDesktopSettings = (patch: DesktopSettingsPatch) =>
  desktop(patch);
export async function openDesktopLogs(): Promise<void> {
  await request(OK, "/api/desktop/logs/open", {});
}
