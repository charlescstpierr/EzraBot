import { engineListMigration, V25_ENGINE_KINDS } from '../../src/usage-ledger.js';

/** Takes a current database back to schema v27, for tests that rewind it to an older version by hand. */
export const UNDO_V28 = engineListMigration(V25_ENGINE_KINDS);
