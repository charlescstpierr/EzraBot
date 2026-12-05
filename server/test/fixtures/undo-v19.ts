import { UNDO_V20 } from './undo-v20.js';

/** Takes a current database back to schema v18, for tests that rewind it to an older version by hand. */
export const UNDO_V19 = `${UNDO_V20}
DROP TRIGGER usage_ledger_kept;
DROP TRIGGER usage_ledger_immutable;
DROP TRIGGER usage_ledger_owner;
DROP TABLE usage_ledger;
DROP TRIGGER attempts_engine_frozen;
ALTER TABLE attempts DROP COLUMN engine;
ALTER TABLE bots DROP COLUMN engine;
`;
