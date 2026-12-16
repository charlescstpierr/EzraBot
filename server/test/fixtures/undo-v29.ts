/** Takes a current database back to schema v28, for tests that rewind it to an older version by hand. */
export const UNDO_V29 = `
ALTER TABLE origins DROP COLUMN entry;
ALTER TABLE works DROP COLUMN entry;
`;
