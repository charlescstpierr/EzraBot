/** Takes a current database back to schema v31, for tests that rewind it to an older version by hand. */
export const UNDO_V32 = `
DROP INDEX threads_by_channel_room;
ALTER TABLE threads DROP COLUMN channel_room;
ALTER TABLE origins DROP COLUMN channel_conversation;
`;
