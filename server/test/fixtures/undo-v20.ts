import { UNDO_V21 } from './undo-v21.js';

/** Takes a current database back to schema v19, for tests that rewind it to an older version by hand. */
export const UNDO_V20 = `${UNDO_V21}
DROP TRIGGER uploads_kept;
DROP TRIGGER uploads_attached_once;
DROP TABLE uploads;
DROP TRIGGER one_running_chat_per_bot_and_thread;
CREATE TRIGGER one_running_chat_per_bot_and_thread BEFORE INSERT ON attempts
  WHEN NEW.state = 'running' AND NEW.lane = 'chat' AND EXISTS(SELECT 1 FROM attempts ra JOIN works rw ON rw.id = ra.work_id JOIN messages rm ON rm.id = rw.request_message_id
  WHERE ra.state = 'running' AND ra.lane = 'chat' AND (rw.bot_id = (SELECT bot_id FROM works WHERE id = NEW.work_id)
    OR rm.bot_id = (SELECT m.bot_id FROM works w JOIN messages m ON m.id = w.request_message_id WHERE w.id = NEW.work_id)))
  BEGIN SELECT RAISE(ABORT, 'one running chat call per character and per thread'); END;
DROP TRIGGER messages_live_thread;
DROP INDEX messages_by_thread;
ALTER TABLE messages DROP COLUMN chat_thread_id;
DROP TRIGGER threads_kept;
DROP TRIGGER threads_identity;
DROP TRIGGER bots_default_thread;
DROP TRIGGER threads_live_bot;
DROP TABLE threads;
`;
