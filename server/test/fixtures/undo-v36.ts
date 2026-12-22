/** Takes a current database back to schema v35, for tests that rewind it to an older version by hand. */
export const UNDO_V36 = `
DROP TABLE mission_checks;
ALTER TABLE reservations DROP COLUMN source_root_id;
`;
