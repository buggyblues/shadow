-- Invitations are account commands. Only the creative service can establish
-- which project, owner and Space the invitation still applies to.
CREATE TABLE project_invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_key text NOT NULL CHECK (length(project_key) BETWEEN 1 AND 128),
 project_generation text NOT NULL,
 space_id text,
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 guest_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 friendship_id uuid REFERENCES friendships(id) ON DELETE SET NULL,
 request_id uuid NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','revoked','expired')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '7 days',
 responded_at timestamptz,
 revoked_at timestamptz,
 revoked_by uuid,
 CHECK(owner_id<>guest_id AND expires_at>created_at),
 CHECK((status='revoked')=(revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
 CHECK(status NOT IN ('accepted','declined') OR responded_at IS NOT NULL),
 UNIQUE(owner_id,request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX project_invitation_current ON project_invitations(project_key,project_generation,owner_id,guest_id,coalesce(space_id,''))
 WHERE status IN ('accepted','pending');
--> statement-breakpoint
CREATE INDEX project_invitation_inbox ON project_invitations(guest_id,created_at DESC,id);
--> statement-breakpoint
CREATE INDEX project_invitation_sent ON project_invitations(owner_id,created_at DESC,id);
--> statement-breakpoint
-- A narrow read contract. Pending invitations and their request IDs are private.
CREATE VIEW platform_project_guests_v1 AS
 SELECT id AS invitation_id,project_key,project_generation,space_id,owner_id::text,guest_id::text AS actor_id
 FROM project_invitations WHERE status='accepted';
--> statement-breakpoint
ALTER TABLE notification_entries DROP CONSTRAINT notification_entries_kind_check,
  ADD CONSTRAINT notification_entries_kind_check CHECK(kind IN (
    'project.reply','project.mention','project.invited','project.accepted',
    'creator.followed','note.liked','note.rated','note.commented','comment.replied',
    'dm.message','message.mention','message.reply','friend.requested',
    'server.join_requested','server.join_approved','server.join_rejected',
    'channel.join_requested','channel.join_approved','channel.join_rejected',
    'order.paid','order.shipped'
  ));
--> statement-breakpoint
CREATE UNIQUE INDEX notification_project_invitation ON notification_entries(resource_id,kind)
  WHERE kind IN ('project.invited','project.accepted');
