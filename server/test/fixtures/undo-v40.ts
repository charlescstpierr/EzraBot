/** Takes a current database back to schema v39. */
export const UNDO_V40 = `
DROP TABLE desktop_steps;
DROP INDEX gesture_receipts_by_attempt;
ALTER TABLE attempts DROP COLUMN stop_cause;
ALTER TABLE attempts DROP COLUMN desktop_calls;
ALTER TABLE attempts DROP COLUMN desktop_ms;
`;
