import { UNDO_V27 } from './undo-v27.js';

/** Takes a current database back to schema v25, for tests that rewind it to an older version by hand. */
export const UNDO_V26 = `${UNDO_V27}
DROP TABLE profile;
`;
