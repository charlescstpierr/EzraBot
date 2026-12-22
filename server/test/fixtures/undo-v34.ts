import { UNDO_V35 } from './undo-v35.js';

export const UNDO_V34 = `${UNDO_V35}
DROP TRIGGER origins_channel_designation;
ALTER TABLE origins DROP COLUMN channel_designation;
ALTER TABLE threads DROP COLUMN channel_private;
DROP TABLE channel_designations;
`;
