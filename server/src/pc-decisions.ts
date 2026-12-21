// docs/desktop.md#frontière-de-sécurité
/**
 * The person's decisions on the PC that a click of the desktop pilot must never make (#443). The pilot sends real input to
 * the whole GNOME desktop, the EzraBot window and any browser on it included, and `isTrusted` cannot tell its clicks from
 * the person's. While a pilot session may be open, the server refuses these requests from the PC. Nothing is kept to replay.
 * Typing and sending a message, reading, and any stop, pause or cancel stay open. The phone and the chat channels have their
 * own servers and their own screens: the pilot cannot reach them.
 */

export const PILOT_BUSY = 'Le Bot agit sur le bureau. Arrêtez-le, puis décidez.';

/** Command types of the PC's command routes (`/api/commands`, `/api/tools/commands`, `/api/agents/commands`, `/api/memory/commands`). */
const DECISION_COMMANDS: ReadonlySet<string> = new Set([
  // The answer to a pending proposal, yes or no.
  'tools.approve', 'tools.refuse', 'tools.report.retry', 'publication.approve', 'publication.reject', 'doc.adopt', 'doc.dismiss',
  // A right of a Bot, in either direction.
  'tools.grant', 'tools.revoke', 'subscription.revoke',
  // What starts or widens a Bot's work without a message: routines, check-ins, event subscriptions, missions and their projects.
  'routine.activate', 'routine.resume', 'checkin.activate', 'checkin.resume',
  'subscription.create', 'subscription.update', 'subscription.activate', 'subscription.resume',
  'project.add', 'project.update', 'mission.create', 'mission.resume', 'mission.continue', 'mission.revise', 'mission.review', 'mission.accept',
  'mission.budget',
  // A consent to send a Bot's memory to its service.
  'memory.enable', 'memory.resume',
  // A deletion the person confirms by typing a name.
  'bot.delete', 'storage.purge', 'memory.forget', 'memory.reset',
]);

/** POST and DELETE routes of the PC that are a decision whatever their body. Gouvernance writes count in either direction. */
const DECISION_ROUTES: readonly RegExp[] = [
  // Approval rules, the provider key and the link of an account.
  /^\/api\/tools\/(?:rules|rules\/revoke|provider-key|provider-key\/remove|link|connections\/[^/]+\/link)$/,
  // A « Navigateur des Bots » gesture that waits for the PC, its unblock, a session given to a thread, the control given back.
  /^\/api\/browser-sessions\/[^/]+\/(?:approval|unlock|attach|release)$/,
  /^\/api\/skills\/(?:approve|revoke)$/,
  // Phones: pairing, their rights and their keys.
  /^\/api\/devices\//,
  // A chat channel: who may write to a Bot, its start, its unblock. Its stop stays open.
  /^\/api\/channels\/[^/]+\/(?:config|start|release-unknown)$/,
  /^\/api\/providers\/config(?:\/remove|\/decision|\/decision\/remove)?$/,
  /^\/api\/providers\/oauth\/xai\/(?:start|disconnect)$/,
  // Budgets, tokens and services.
  /^\/api\/integrations\/config(?:\/remove)?$/,
  /^\/api\/desktop\/settings$/,
  // The reads an event subscription may use.
  /^\/api\/events\/commands$/,
];

/** A request whose route alone makes it a decision. Reads never are. */
export function decisionRoute(method: string | undefined, path: string): boolean {
  return (method === 'POST' || method === 'DELETE') && DECISION_ROUTES.some(route => route.test(path));
}

/** A command, by its `type`, that is a decision. */
export function decisionCommand(type: unknown): boolean {
  return typeof type === 'string' && DECISION_COMMANDS.has(type);
}
