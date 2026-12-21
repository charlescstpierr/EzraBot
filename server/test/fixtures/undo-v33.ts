/** Takes a current database back to schema v32, for tests that rewind it to an older version by hand. */
export const UNDO_V33 = `
DROP TABLE mission_checks;
ALTER TABLE reservations DROP COLUMN source_root_id;
`;
