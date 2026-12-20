/**
 * Every page and panel outside the chat, in one module. The app reads it once, from `/chunks/`, at the first visit of
 * any of them: one request instead of one per page, and nothing of it before the chat shows.
 */
export { DocumentPanel } from "./documents/panel";
export { MissionPanel } from "./missions/panel";
export { MissionList } from "./missions/list";
export { ProjectsPage } from "./projects";
export { CharactersPage, BotPagePanel } from "./characters";
export { ResultsPage } from "./results";
export { NeedsYouPage } from "./needs-you";
export { RoutinesPage } from "./routines";
export { EventsPage } from "./events";
export { GovernancePage } from "./governance";
export { BrowserSessionPanel } from "./browser-session/panel";
export { PreferencesModalContent } from "./preferences";
export { AccessOverview } from "./access";
