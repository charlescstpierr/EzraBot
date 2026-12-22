import { UNDO_V39 } from './undo-v39.js';

/** Takes a current database back to schema v37. */
export const UNDO_V38 = `${UNDO_V39}
ALTER TABLE origins DROP COLUMN desktop_session;
`;
