import { engineListMigration, V19_ENGINE_KINDS } from '../../src/usage-ledger.js';
import { UNDO_V26 } from './undo-v26.js';

/** Takes a current database back to schema v24, for tests that rewind it to an older version by hand. */
export const UNDO_V25 = UNDO_V26 + engineListMigration(V19_ENGINE_KINDS);
