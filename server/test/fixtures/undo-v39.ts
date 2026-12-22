/** Takes a current database back to schema v38. */
export const UNDO_V39 = `
DROP TABLE desktop_steps;
ALTER TABLE attempts DROP COLUMN desktop_closed;
ALTER TABLE attempts DROP COLUMN desktop_ms;
`;
