import { UNDO_V33 } from './undo-v33.js';

/** Takes a current database back to schema v31, for tests that rewind it to an older version by hand. */
export const UNDO_V32 = `${UNDO_V33}
ALTER TABLE origins DROP COLUMN input;
`;
