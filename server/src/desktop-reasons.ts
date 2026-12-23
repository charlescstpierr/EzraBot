// docs/desktop.md#trace-des-gestes
import type { DesktopOutcome } from './desktop-trace-protocol.js';

/**
 * `asked`: the person had the question, so its time is theirs. `again`: the question could not be put, and the Bot may ask it again
 * in this turn.
 */
export type ReasonMeaning = { outcome: DesktopOutcome; asked: boolean; again: boolean };
const means = (outcome: DesktopOutcome, { asked = false, again = false } = {}): ReasonMeaning => ({ outcome, asked, again });

const STOPPED = means('stopped', { asked: true });
const ANSWERED = means('not_confirmed', { asked: true });
const NEVER_SHOWN = means('not_asked');
const NOT_PUT = means('not_asked', { again: true });
/** Also for a question that may have been on the screen: nothing says so, and its time is not counted as the person's. */
const FAILED = means('refused');

/**
 * Every code that says why a gesture did not leave, a question ended without a yes, or a turn stopped: those of this server, then those
 * of the desktop app (desktop/src/desktop-pilot.ts, pilot-confirm.ts and pilot-stop.ts, with `_` for `-`).
 * Only an explicit act of the person is `stopped`. The kind of a stop (`quit`, `interrupt`, `takeover`) is not one: it says what stops,
 * and its cause, when the app gives one, says who asked (driver-lease.ts). `indicator_closed` also comes from an app that closes.
 */
export const DESKTOP_REASONS = {
  thread: STOPPED, user: STOPPED, shortcut: STOPPED, human: STOPPED, voice: STOPPED, held: means('stopped'),
  refused: ANSWERED, silence: ANSWERED,
  not_shown: NEVER_SHOWN, reserved: NEVER_SHOWN, outside: NEVER_SHOWN,
  confirming: NOT_PUT, busy: NOT_PUT, invalid: NOT_PUT, no_shortcut: NOT_PUT,
  changed: means('changed'),
  locked_work: FAILED, no_right: FAILED, no_session: FAILED, turn_over: FAILED, no_word: FAILED, approval: FAILED, focus: FAILED, withdrawn: FAILED,
  timeout: FAILED, link: FAILED, helper_exit: FAILED, stopped: FAILED, expired: FAILED, no_frame: FAILED,
  quit: FAILED, mute: FAILED, interrupt: FAILED, takeover: FAILED, caution: FAILED,
  indicator_closed: FAILED, indicator_failed: FAILED, no_indicator: FAILED, server_lost: FAILED, suspend: FAILED,
  locked: FAILED, cancelled: FAILED, no_control: FAILED, portal_closed: FAILED, portal_error: FAILED, stream_ended: FAILED, gnome_lost: FAILED,
  invalid_source: FAILED, protocol: FAILED, missing_dependency: FAILED, not_gnome_wayland: FAILED, missing_portal: FAILED, no_monitor_source: FAILED,
  no_pointer_metadata: FAILED, no_independent_stop: FAILED,
} as const satisfies Record<string, ReasonMeaning>;
export type DesktopReason = keyof typeof DESKTOP_REASONS;

export const isReason = (code: string): code is DesktopReason => Object.hasOwn(DESKTOP_REASONS, code);
/** A code this server does not know is a failure, never an act of the person. */
export const meaningOf = (reason: string): ReasonMeaning => (isReason(reason) ? DESKTOP_REASONS[reason] : FAILED);
export const byPerson = (reason: string): boolean => meaningOf(reason).outcome === 'stopped';
