import { UNDO_V32 } from './undo-v32.js';

/** Takes a current database back to schema v30, for tests that rewind it to an older version by hand. */
export const UNDO_V31 = `${UNDO_V32}
DROP TABLE gesture_receipts;
`;
