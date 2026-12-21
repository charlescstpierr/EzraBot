export const UNDO_V34 = `
DROP TRIGGER origins_channel_principal;
ALTER TABLE origins DROP COLUMN channel_sender;
ALTER TABLE origins DROP COLUMN channel_account;
DROP TABLE channel_designations;
`;
