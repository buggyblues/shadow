-- This anchor is part of the control plane, not of the guest profile.
-- Replacing an old encrypted blob must not restore an old login.
ALTER TABLE cloud_workstations
  ADD COLUMN retain_home boolean,
  ADD COLUMN home_checkpoint uuid,
  ADD COLUMN home_saved_at timestamptz,
  ADD CONSTRAINT private_home_anchor CHECK ((home_checkpoint IS NULL) = (home_saved_at IS NULL));
