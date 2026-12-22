// docs/desktop.md#agir-sur-mon-bureau
/**
 * The desktop gestures with no reliable answer, as the PC chat sees them (#444). Served by the PC server only: the phone
 * server and the Bot have no route to them. No text, key, position or image of the screen: the receipt keeps none.
 */
export const DESKTOP_GESTURES_PATH = '/api/desktop/gestures';
/** `POST { receiptId }`: the person checked the screen. Lifts the lock, keeps the receipt, sends nothing again. */
export const DESKTOP_GESTURES_UNLOCK_PATH = '/api/desktop/gestures/unlock';

/** `action`: `move`, `click`, `double_click`, `right_click`, `scroll`, `keys` or `type`. `locked`: no new gesture of the work leaves. */
export type DesktopGestureReceipt = {
  id: string;
  workId: string;
  action: string;
  state: 'sent' | 'refused' | 'unverified' | 'observed' | 'unknown';
  sentAt: string;
  endedAt: string | null;
  locked: boolean;
};

export type DesktopGesturesReply = { ok: true; receipts: DesktopGestureReceipt[] };
/** `receipt`: the same receipt, read again after the change. */
export type DesktopGestureUnlockReply = { ok: true; receipt: DesktopGestureReceipt; receipts: DesktopGestureReceipt[] };
