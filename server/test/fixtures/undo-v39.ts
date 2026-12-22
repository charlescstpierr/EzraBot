/** Takes a current database back to schema v38. */
export const UNDO_V39 = `
DROP TABLE desktop_steps;
DROP INDEX gesture_receipts_by_attempt;
ALTER TABLE attempts DROP COLUMN stop_cause;
ALTER TABLE attempts DROP COLUMN desktop_calls;
ALTER TABLE attempts DROP COLUMN desktop_ms;
`;
