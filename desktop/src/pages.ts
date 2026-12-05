const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.4rem; margin: 0 0 1rem; }
  p { line-height: 1.5; }
  pre { white-space: pre-wrap; font-size: .8rem; max-height: 12rem; overflow: auto; padding: .75rem; border-radius: 6px; background: color-mix(in srgb, CanvasText 8%, Canvas); }
  nav { display: flex; gap: .75rem; margin-top: 1.5rem; }
  a { padding: .55rem 1.1rem; border-radius: 6px; text-decoration: none; border: 1px solid currentColor; color: inherit; }
  a.primary { background: #3157d5; border-color: #3157d5; color: white; }
`;

function escape(text: string): string {
  return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
  return `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`;
}

export function startingPage(): string {
  return page('EzraBot', '<h1>EzraBot démarre…</h1><p>Le serveur local se prépare.</p>');
}

/** The links use the ezrabot: scheme; the main process intercepts them and never navigates. */
export function errorPage(message: string, detail: string): string {
  const details = detail.trim() ? `<details><summary>Détails techniques</summary><pre>${escape(detail.trim())}</pre></details>` : '';
  return page('EzraBot — erreur', `<h1>EzraBot n’a pas pu démarrer</h1><p>${escape(message)}</p>${details}
<nav><a class="primary" href="ezrabot:retry">Réessayer</a><a href="ezrabot:quit">Quitter</a></nav>`);
}
