import { engineListMigration, V25_ENGINE_KINDS } from '../../src/usage-ledger.js';
import { UNDO_V29 } from './undo-v29.js';

/** Takes a current database back to schema v27, for tests that rewind it to an older version by hand. */
export const UNDO_V28 = `${UNDO_V29}${engineListMigration(V25_ENGINE_KINDS)}`;
