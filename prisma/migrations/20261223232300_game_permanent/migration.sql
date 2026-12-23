BEGIN;
-- A null end date grants permanent access. The owner's reserved slot remains read-only.
ALTER TABLE game_profiles DROP CONSTRAINT game_slot_valid;
ALTER TABLE game_profiles ADD CONSTRAINT game_slot_valid CHECK (
  (slot = 0 AND expires_at IS NULL AND status = 'active' AND issued AND sync_action IS NULL)
  OR (slot BETWEEN 1 AND 999999999 AND (expires_at IS NOT NULL OR status <> 'expired'))
);
COMMIT;
