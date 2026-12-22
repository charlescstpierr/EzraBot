export const UNDO_V39 = `
DROP TRIGGER mission_check_evidence;
DROP TRIGGER reservation_mission_evidence;
ALTER TABLE mission_checks DROP COLUMN folder;
ALTER TABLE reservations DROP COLUMN source_writes;
ALTER TABLE reservations DROP COLUMN source_folder;
`;
