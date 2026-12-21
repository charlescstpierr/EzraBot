/** Takes a current database back to schema v30, for tests that rewind it to an older version by hand. */
export const UNDO_V31 = `
DROP TABLE gesture_receipts;
`;
