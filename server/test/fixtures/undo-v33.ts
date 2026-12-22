import { UNDO_V34 } from './undo-v34.js';

export const UNDO_V33 = `${UNDO_V34}
DROP TRIGGER origins_channel_conversation;
DROP INDEX threads_by_channel_room;
ALTER TABLE threads DROP COLUMN channel_room;
ALTER TABLE origins DROP COLUMN channel_conversation;
`;
