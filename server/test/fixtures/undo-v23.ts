import { UNDO_V24 } from './undo-v24.js';

/** Takes a current database back to schema v22, for tests that rewind it to an older version by hand. */
export const UNDO_V23 = `${UNDO_V24}
DROP TABLE event_cursors;
DROP TRIGGER event_subscriptions_forward;
ALTER TABLE event_subscriptions DROP COLUMN reads;
CREATE TRIGGER event_subscriptions_forward BEFORE UPDATE ON event_subscriptions
  WHEN NEW.id IS NOT OLD.id OR NEW.transport IS NOT OLD.transport OR NEW.trigger_id IS NOT OLD.trigger_id
    OR NEW.trigger_slug IS NOT OLD.trigger_slug OR NEW.account_id IS NOT OLD.account_id OR NEW.bot_id IS NOT OLD.bot_id
    OR NEW.created_at IS NOT OLD.created_at OR NEW.revision < OLD.revision
    OR (OLD.state = 'revoked' AND NEW.state <> 'revoked') OR (NEW.state = 'inactive' AND OLD.state <> 'inactive')
  BEGIN SELECT RAISE(ABORT, 'a subscription keeps its identity, moves forward and stays revoked'); END;
`;
