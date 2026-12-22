export const UNDO_V38 = `
ALTER TABLE mission_checks DROP COLUMN folder;
ALTER TABLE reservations DROP COLUMN source_writes;
ALTER TABLE reservations DROP COLUMN source_folder;
`;
