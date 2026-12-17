/**
 * The login page of the PC server. The secret comes in the fragment of the terminal link, which the browser never
 * sends: it is cleared from the address at once, then traded for an HttpOnly session cookie by `POST /api/session`.
 * The same page answers a visit to `/`, `/advanced` or `/devices` without a session; it reopens that page after login.
 */
const PAGES = new Set(['/', '/advanced', '/devices']);
const next = PAGES.has(location.pathname) ? location.pathname : '/';
const fromLink = location.hash.slice(1);
// Before any request and any paint: the secret leaves the address bar and the history entry.
if (fromLink) history.replaceState(null, '', location.pathname + location.search);

/** The secret of a pasted link, or the pasted text as is. */
function secretOf(text: string): string {
  const trimmed = text.trim();
  const at = trimmed.indexOf('#');
  return at >= 0 ? trimmed.slice(at + 1) : trimmed;
}

function say(text: string, waiting = false): void {
  const status = document.getElementById('statut');
  if (!status) return;
  status.textContent = text;
  status.classList.toggle('attente', waiting);
}

async function signIn(secret: string): Promise<void> {
  say('Connexion…', true);
  let response: Response;
  try {
    response = await fetch('/api/session', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret }),
    });
  } catch {
    say('Le serveur d’EzraBot ne répond pas. Vérifiez qu’il tourne, puis réessayez.');
    return;
  }
  if (response.ok) {
    location.replace(next);
    return;
  }
  const data: unknown = await response.json().catch(() => null);
  say(data !== null && typeof data === 'object' && 'message' in data && typeof data.message === 'string' ? data.message : `Connexion refusée (${response.status}).`);
}

document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('connexion');
  const input = document.getElementById('lien');
  if (form instanceof HTMLFormElement && input instanceof HTMLInputElement) {
    form.addEventListener('submit', event => {
      event.preventDefault();
      const secret = secretOf(input.value);
      input.value = '';
      if (secret) void signIn(secret);
    });
  }
  if (fromLink) void signIn(fromLink);
});
