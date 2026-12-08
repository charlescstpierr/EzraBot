/** Takes a current database back to schema v23, for tests that rewind it to an older version by hand. */
export const UNDO_V24 = `
DROP TABLE channel_settings;
DROP TABLE channel_outbox;
DROP TABLE channel_receipts;
DROP TABLE channel_cursors;
`;
