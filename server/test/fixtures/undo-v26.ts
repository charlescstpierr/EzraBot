/** Takes a current database back to schema v25, for tests that rewind it to an older version by hand. */
export const UNDO_V26 = `
DROP TABLE profile;
`;
