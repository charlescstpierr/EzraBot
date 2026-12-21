export const UNDO_V33 = `
DROP TRIGGER origins_channel_conversation;
DROP INDEX threads_by_channel_room;
ALTER TABLE threads DROP COLUMN channel_room;
ALTER TABLE origins DROP COLUMN channel_conversation;
`;
