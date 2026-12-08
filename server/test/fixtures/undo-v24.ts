import { UNDO_V25 } from './undo-v25.js';

/** Takes a current database back to schema v23, for tests that rewind it to an older version by hand. */
export const UNDO_V24 = `${UNDO_V25}
DROP TABLE channel_settings;
DROP TABLE channel_outbox;
DROP TABLE channel_receipts;
DROP TABLE channel_cursors;
`;
