import { UNDO_V22 } from './undo-v22.js';

/** Takes a current database back to schema v20, for tests that rewind it to an older version by hand. */
export const UNDO_V21 = `${UNDO_V22}
DROP TRIGGER origins_checkin;
DROP TRIGGER checkin_facts_kept;
DROP TRIGGER checkin_facts_forward;
DROP TABLE checkin_facts;
DROP TRIGGER checkin_state_forward;
DROP TABLE checkin_state;
DROP TRIGGER checkin_windows_origin;
DROP TRIGGER checkin_windows_kept;
DROP TRIGGER checkin_windows_forward;
DROP TABLE checkin_windows;
ALTER TABLE routine_revisions DROP COLUMN repeat;
`;
