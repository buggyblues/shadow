import { sql } from 'drizzle-orm'

// Both the recipient's list and notification targets resolve the same live
// project generation. Ending a friendship invalidates a pending invitation.
// Once accepted, the guest can leave or the owner can revoke independently.
export const invitationSource = sql`
  project_invitations i
  join application_project_targets_v1 t on t.project_key=i.project_key
   and t.project_generation=i.project_generation and t.owner_id=i.owner_id::text
   and t.space_id is not distinct from i.space_id
  join users inviter on inviter.id=i.owner_id and not inviter.is_bot and inviter.suspended_at is null
  join users guest on guest.id=i.guest_id and not guest.is_bot and guest.suspended_at is null
  left join friendships relation on relation.id=i.friendship_id and relation.status='accepted'`

export const visibleInvitation = sql`(
  (i.status='pending' and i.expires_at>statement_timestamp() and relation.id is not null
    and not exists(select 1 from friendships b where b.status='blocked'
      and ((b.requester_id=i.owner_id and b.addressee_id=i.guest_id)
        or (b.requester_id=i.guest_id and b.addressee_id=i.owner_id))))
  or (i.status='accepted' and exists(select 1 from studio_service_access_v1 g
    where g.actor_id=i.guest_id::text and g.project_key=i.project_key))
)`

export const invitationsReady = sql`to_regclass(format('%I.application_project_targets_v1',current_schema())) is not null
  and to_regclass(format('%I.studio_service_access_v1',current_schema())) is not null
  and to_regclass(format('%I.platform_project_guests_v1',current_schema())) is not null
  and to_regclass(format('%I.project_invitations',current_schema())) is not null`
