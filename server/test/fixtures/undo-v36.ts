import { UNDO_V37 } from './undo-v37.js';

export const UNDO_V36 = `${UNDO_V37}
DROP TABLE mission_checks;
ALTER TABLE reservations DROP COLUMN source_root_id;
`;
