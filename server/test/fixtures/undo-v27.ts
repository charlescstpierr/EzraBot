/** Takes a current database back to schema v26, for tests that rewind it to an older version by hand. */
export const UNDO_V27 = `
ALTER TABLE origins DROP COLUMN channel_kind;
DROP TABLE preferences;
`;
