/** Takes a current database back to schema v29, for tests that rewind it to an older version by hand. */
export const UNDO_V30 = `
ALTER TABLE origins DROP COLUMN desktop_mode;
`;
