-- Each registered Studio Bot owns a hosting. Granting access to the user's
-- workstation is separate from selecting a computer for isolated execution.
ALTER TABLE cloud_studio_hostings
 ADD COLUMN computer_access text NOT NULL DEFAULT 'isolated'
 CONSTRAINT cloud_studio_computer_access CHECK (computer_access IN ('isolated','workspace','desktop'));
--> statement-breakpoint
DROP INDEX cloud_studio_active_computer;
--> statement-breakpoint
CREATE INDEX cloud_studio_active_computer
 ON cloud_studio_hostings(computer_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
-- Release only a legacy slot that was populated by this exact Studio hosting.
-- A different owner, revision or managed/non-Studio hosting is left untouched.
UPDATE cloud_computers c SET hosting_id=NULL, seed_revision=NULL
 FROM cloud_studio_hostings s
 JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
 WHERE c.id=s.computer_id AND c.user_id=s.user_id AND c.hosting_id=s.hosting_id
   AND c.seed_revision=s.revision AND NOT c.agent_enabled;
