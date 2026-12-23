// docs/desktop.md#frontière-de-sécurité
/**
 * The person's decisions on the PC that a click of the desktop pilot must never make (#443). The pilot sends real input to
 * the whole GNOME desktop, the EzraBot window and any browser on it included, and `isTrusted` cannot tell its clicks from
 * the person's. While a pilot session may be open, the server refuses these requests from the PC. Nothing is kept to replay.
 * The phone and the chat channels have their own servers and their own screens: the pilot cannot reach them.
 *
 * Safety first: each command type and each route of the PC is in exactly one list, decision or open, and a test fails when a
 * new one is in neither (test/pc-decisions.test.ts). A write to a route in neither list is refused during a session too.
 * Open is only what cannot give the Bot more than the person typed: a message, an attachment, a read, a draft or local view
 * state, a new thread, the same turn again, and every stop, pause or cancel. Everything else is a decision.
 */

export const PILOT_BUSY = 'Le Bot agit sur le bureau. Arrêtez-le, puis décidez.';
/** The `code` of the refusal on the « Navigateur des Bots » routes, whose panel reads codes. */
export const PILOT_BUSY_CODE = 'pilot_busy';

/** Command types of the PC's command routes: `/api/commands`, and the `commands` of `tools`, `agents`, `memory` and `events`. */
export const DECISION_COMMANDS: ReadonlySet<string> = new Set([
  // The answer to a pending proposal, yes or no, a request to publish, and the acceptance of a Bot's work.
  'tools.approve', 'tools.refuse', 'tools.report.retry', 'publication.propose', 'publication.approve', 'publication.reject', 'doc.adopt', 'doc.dismiss',
  'work.accept',
  // A right of a Bot, in either direction: a service, an event subscription, a folder it works in.
  'tools.grant', 'tools.revoke', 'tools.replies.decide', 'subscription.revoke', 'project.archive',
  // A Bot's configuration: what it is told and remembers, and the engine and model that spend the budget.
  'bot.create', 'bot.update', 'bot.configure', 'memory.create', 'memory.update', 'memory.import', 'memory.declare', 'memory.correct',
  // What starts or widens a Bot's work without a message: routines, check-ins, event subscriptions, missions, their projects
  // and budgets, the next step of a document. An update of an active routine keeps it active with its new text, dates and cap.
  'routine.create', 'routine.update', 'routine.activate', 'routine.resume', 'checkin.activate', 'checkin.resume',
  'subscription.create', 'subscription.update', 'subscription.activate', 'subscription.resume', 'subscription.reads',
  'project.add', 'project.update', 'mission.create', 'mission.resume', 'mission.continue', 'mission.revise', 'mission.review', 'mission.accept',
  'mission.budget', 'mission.inspect', 'mission.authorize', 'task.continue',
  // A consent to send a Bot's memory to its service.
  'memory.enable', 'memory.resume',
  // A deletion.
  'bot.delete', 'storage.purge', 'memory.delete', 'memory.exclude', 'memory.forget', 'memory.reset', 'routine.delete',
  // The person's profile and preferences: the name the Bots read, and how they write.
  'profile.update', 'preferences.update',
  // The active Bot: a chat channel that names no Bot gives its outside senders to it.
  'bot.select',
]);

export const OPEN_COMMANDS: ReadonlySet<string> = new Set([
  // The person's own words: a message, a new goal or detail of a task, an edit of a document's text.
  'message.say', 'message.send', 'task.intent', 'task.edit', 'version.edit', 'version.restore',
  // Threads and local view state.
  'thread.create', 'thread.rename', 'thread.archive',
  // The same request again, after a failure or a stop: `work.retry` runs only a work whose next step is a retry.
  'work.retry',
  // Every stop, pause or cancel.
  'work.cancel', 'routine.pause', 'checkin.pause', 'subscription.pause', 'mission.stop',
]);

/** POST and DELETE routes of the PC that are a decision whatever their body. Gouvernance writes count in either direction. */
export const DECISION_ROUTES: readonly RegExp[] = [
  // Approval rules, the provider key and the link of an account.
  /^\/api\/tools\/(?:rules|rules\/revoke|provider-key|provider-key\/remove|link|connections\/[^/]+\/link)$/,
  // « Navigateur des Bots »: a gesture that waits for the PC, its unblock, a session given to a thread, and the control taken
  // with the person's input: under that control, input goes to the Bots' browser with no approval.
  /^\/api\/browser-sessions\/[^/]+\/(?:approval|unlock|attach|takeover|input)$/,
  /^\/api\/skills\/(?:approve|revoke)$/,
  // Phones: pairing, their rights and their keys.
  /^\/api\/devices\//,
  // A chat channel: who may write to a Bot, its start, its unblock. Its stop stays open.
  /^\/api\/channels\/[^/]+\/(?:config|personal|start|release-unknown)$/,
  /^\/api\/providers\/config(?:\/remove|\/decision|\/decision\/remove)?$/,
  /^\/api\/providers\/oauth\/xai\/(?:start|disconnect)$/,
  // Budgets, tokens and services.
  /^\/api\/integrations\/config(?:\/remove)?$/,
  /^\/api\/desktop\/settings$/,
  // The unlock of a desktop gesture with no reliable answer (#444): it lets the Bot act on the desktop again.
  /^\/api\/desktop\/gestures\/unlock$/,
  // The reads an event subscription may use.
  /^\/api\/events\/commands$/,
  // The person's photo, which the Bots' pages show.
  /^\/api\/profile\/photo$/,
];

/** Every other route of the PC. A route here may still carry decisions: a command route judges each command by its type. */
export const OPEN_ROUTES: readonly RegExp[] = [
  // Command routes: each command is in one of the two lists above.
  /^\/api\/(?:commands|tools\/commands|agents\/commands|memory\/commands)$/,
  // Attachments: upload, discard, download.
  /^\/api\/attachments(?:\/[^/]+(?:\/download)?)?$/,
  // « Navigateur des Bots »: open a page to watch, watch it, wake, suspend or close it. Giving the control back stays open:
  // closing the panel's stream gives it back too (`disconnect`), and each gesture of the Bot still waits for `approval`.
  /^\/api\/browser-sessions(?:\/[^/]+)?$/,
  /^\/api\/browser-sessions\/[^/]+\/(?:frame(?:\/[^/]+)?|stream|resume|suspend|release)$/,
  // Stops and cancels.
  /^\/api\/channels\/[^/]+\/stop$/, /^\/api\/providers\/oauth\/xai\/cancel$/,
  // Drafts and checks: they change no right and start no work.
  /^\/api\/skills\/drafts(?:\/from-thread)?$/, /^\/api\/tools\/(?:rules\/what-if|links\/[^/]+\/check)$/,
  /^\/api\/providers\/config\/(?:decision\/check|refresh)$/, /^\/api\/integrations\/config\/podman\/check$/, /^\/api\/desktop\/logs\/open$/,
  // Reads, and the sign-in of this browser.
  /^\/api\/(?:view|stream|catalog|diagnostics|export|session|channels|devices|memory\/provenance)$/,
  /^\/api\/desktop\/(?:gestures|trace)$/,
  /^\/api\/skills(?:\/(?!approve$|revoke$|drafts)[^/]+)?$/,
  /^\/api\/agents\/(?:catalog|view|missions\/[^/]+)$/,
  /^\/api\/tools\/(?:audit|available|callback|catalog)$/, /^\/api\/providers\/oauth\/xai\/status$/,
  /^\/api\/messages\/[^/]+\/(?:download|preview|visuals\/\d+)$/, /^\/api\/(?:publications|versions)\/[^/]+\/(?:download|preview)$/,
];

/** A request whose route alone makes it a decision. Reads never are. A write to a route in neither list is one: fail closed. */
export function decisionRoute(method: string | undefined, path: string): boolean {
  if (method !== 'POST' && method !== 'DELETE') return false;
  return DECISION_ROUTES.some(route => route.test(path)) || !OPEN_ROUTES.some(route => route.test(path));
}

/** A command, by its `type`, that is a decision. */
export function decisionCommand(type: unknown): boolean {
  return typeof type === 'string' && DECISION_COMMANDS.has(type);
}

/** A command body, parsed or not, whose `type` is a decision. */
export function decisionBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'type' in body && decisionCommand(body.type);
}
