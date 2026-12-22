import { UNDO_V40 } from './undo-v40.js';

export const UNDO_V39 = `${UNDO_V40}
DROP TRIGGER mission_check_evidence;
DROP TRIGGER reservation_mission_evidence;
ALTER TABLE mission_checks DROP COLUMN folder;
ALTER TABLE reservations DROP COLUMN source_writes;
ALTER TABLE reservations DROP COLUMN source_folder;
`;
