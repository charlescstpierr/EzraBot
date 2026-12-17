import { UNDO_V30 } from './undo-v30.js';

/** Takes a current database back to schema v28, for tests that rewind it to an older version by hand. */
export const UNDO_V29 = `${UNDO_V30}
ALTER TABLE origins DROP COLUMN entry;
ALTER TABLE works DROP COLUMN entry;
`;
