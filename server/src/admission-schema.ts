import { RESERVATION_STATES, SOURCE_KINDS, TARGET_KINDS } from './admission-protocol.js';

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');

/**
 * One row per call that asked to leave. It holds the budget slot and the one-use permit, nothing else:
 * works, missions and service receipts stay in their own registries.
 */
export const ADMISSION_MIGRATION = `
CREATE TABLE reservations(
  id TEXT PRIMARY KEY,
  capability TEXT NOT NULL,
  budget TEXT NOT NULL,
  day TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN (${sqlList(SOURCE_KINDS)})),
  source_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN (${sqlList(TARGET_KINDS)})),
  target_id TEXT NOT NULL,
  target_revision TEXT,
  state TEXT NOT NULL CHECK(state IN (${sqlList(RESERVATION_STATES)})),
  cost_kind TEXT NOT NULL CHECK(cost_kind IN ('known','estimated','unavailable')),
  cost_micros INTEGER CHECK(cost_micros IS NULL OR cost_micros >= 0),
  cost_currency TEXT,
  cost_note TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  started_at TEXT,
  closed_at TEXT,
  CHECK((target_kind = 'chat') = (target_revision IS NULL)),
  CHECK((cost_kind = 'unavailable') = (cost_micros IS NULL)),
  CHECK((cost_micros IS NULL) = (cost_currency IS NULL))
) STRICT;
CREATE UNIQUE INDEX reservations_one_live_target ON reservations(capability, target_kind, target_id) WHERE state <> 'released';
CREATE INDEX reservations_by_budget ON reservations(budget, day) WHERE state <> 'released';
CREATE TRIGGER reservations_insert_reserved BEFORE INSERT ON reservations WHEN NEW.state IS NOT 'reserved'
  BEGIN SELECT RAISE(ABORT, 'a reservation starts reserved'); END;
CREATE TRIGGER reservations_forward BEFORE UPDATE ON reservations
  WHEN NEW.id IS NOT OLD.id OR NEW.capability IS NOT OLD.capability OR NEW.budget IS NOT OLD.budget OR NEW.day IS NOT OLD.day
    OR NEW.source_kind IS NOT OLD.source_kind OR NEW.source_id IS NOT OLD.source_id
    OR NEW.target_kind IS NOT OLD.target_kind OR NEW.target_id IS NOT OLD.target_id OR NEW.target_revision IS NOT OLD.target_revision
    OR NEW.cost_kind IS NOT OLD.cost_kind OR NEW.cost_micros IS NOT OLD.cost_micros OR NEW.cost_currency IS NOT OLD.cost_currency
    OR NEW.reserved_at IS NOT OLD.reserved_at
    OR (NEW.state IS NOT OLD.state AND NOT (
      (OLD.state = 'reserved' AND NEW.state IN ('started','released','unknown'))
      OR (OLD.state = 'started' AND NEW.state IN ('settled','unknown'))))
  BEGIN SELECT RAISE(ABORT, 'a reservation only moves forward and its permit is used once'); END;
CREATE TRIGGER reservations_kept BEFORE DELETE ON reservations BEGIN SELECT RAISE(ABORT, 'reservations are kept'); END;
`;

/**
 * What the missions registry alone cannot prove once an older copy of it is restored: the coordinated mission a step belongs to,
 * NULL for a reservation made before this column, and each final check that left. A check is no model turn, so it reserves nothing.
 */
export const MISSION_DEPARTURE_MIGRATION = `
ALTER TABLE reservations ADD COLUMN source_root_id TEXT;
CREATE TABLE mission_checks(attempt_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, departed_at TEXT NOT NULL) STRICT;
CREATE TRIGGER mission_checks_kept BEFORE DELETE ON mission_checks BEGIN SELECT RAISE(ABORT, 'mission checks are kept'); END;
`;

/**
 * Where a mission call works and whether its sandbox may write there. A restored missions registry can lose the whole mission,
 * and this is then the only trace of its write. NULL in the rows made before these columns. The folder is a digest, never a path.
 */
export const MISSION_FOLDER_MIGRATION = `
ALTER TABLE reservations ADD COLUMN source_folder TEXT;
ALTER TABLE reservations ADD COLUMN source_writes INTEGER CHECK(source_writes IN (0,1));
ALTER TABLE mission_checks ADD COLUMN folder TEXT;
CREATE TRIGGER reservation_mission_evidence BEFORE UPDATE OF source_root_id, source_folder, source_writes ON reservations
  WHEN NEW.source_root_id IS NOT OLD.source_root_id OR NEW.source_folder IS NOT OLD.source_folder OR NEW.source_writes IS NOT OLD.source_writes
  BEGIN SELECT RAISE(ABORT, 'mission evidence cannot change'); END;
CREATE TRIGGER mission_check_evidence BEFORE UPDATE ON mission_checks
  BEGIN SELECT RAISE(ABORT, 'mission evidence cannot change'); END;
`;
