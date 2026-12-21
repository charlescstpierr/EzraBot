export const UNDO_V34 = `
DROP TRIGGER origins_channel_designation;
ALTER TABLE origins DROP COLUMN channel_designation;
DROP TABLE channel_designations;
`;
