/** A refused device request: its status, a stable code for the client and a message for the person. */
export class DeviceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
