// Consumer integration fixture for the v1 project access projection.
export const projectServicesView = `
CREATE VIEW application_projects_v1 AS SELECT id,space_id FROM studio_projects WHERE status='active';
CREATE VIEW application_spaces_v1 AS SELECT id FROM platform_spaces;
CREATE VIEW studio_service_access_v1 AS
 SELECT p.id AS project_key,p.name,p.space_id,member.actor_id,member.role,p.updated_at
 FROM studio_projects p LEFT JOIN platform_spaces s ON p.space_id=s.id
 CROSS JOIN LATERAL (
    SELECT CASE WHEN p.space_id IS NULL THEN p.owner_id ELSE s.owner_id END AS actor_id,'owner'::text AS role
    UNION ALL
    SELECT m.user_id,m.role FROM platform_memberships m
     WHERE m.space_id=s.id AND m.role IN ('editor','viewer') AND m.user_id<>s.owner_id
 ) member
 JOIN platform_creators c ON c.id=member.actor_id
 WHERE p.status='active' AND (p.space_id IS NULL OR (s.id IS NOT NULL AND (s.payload->>'status') IS DISTINCT FROM 'archived'));
`
export const referenceViews = `
CREATE VIEW application_pages_v1 AS SELECT project_id,id FROM studio_canvas_pages;
CREATE VIEW application_placements_v1 AS SELECT project_id,page_id,id FROM studio_reference_placements;
`

export const communityNotificationView = `CREATE VIEW application_notifications_v1 AS
  SELECT e.id,e.recipient_id,
    n.title,NULL::text AS preview,
    jsonb_strip_nulls(jsonb_build_object('type','note','noteId',n.id,'commentId',cm.id)) AS target
  FROM notification_entries e
  LEFT JOIN community_comments cm ON e.kind IN ('note.commented','comment.replied')
    AND cm.id=e.resource_id AND cm.author_id=e.actor_id::text AND NOT cm.deleted
  JOIN community_notes n ON n.id=CASE WHEN e.kind IN ('note.liked','note.rated') THEN e.resource_id ELSE cm.note_id END
    AND n.status='published' AND n.deleted_at IS NULL
  LEFT JOIN platform_spaces s ON s.id=n.space_id
  WHERE (
      (n.space_id IS NULL AND (n.author_id=e.recipient_id::text OR n.visibility='public'))
      OR (s.id IS NOT NULL AND s.payload->>'status' IS DISTINCT FROM 'archived'
        AND (s.owner_id=e.recipient_id::text
          OR (n.visibility='public' AND s.payload->>'visibility'='public')
          OR EXISTS(SELECT 1 FROM platform_memberships mb WHERE mb.space_id=s.id
            AND mb.user_id=e.recipient_id::text AND mb.role IN ('viewer','editor')))))
    AND (e.kind IN ('note.liked','note.rated','note.commented') AND n.author_id=e.recipient_id::text
      OR e.kind='comment.replied' AND EXISTS(
        SELECT 1 FROM community_comments parent WHERE parent.id=cm.parent_id AND parent.note_id=n.id
          AND NOT parent.deleted AND e.recipient_id::text IN (parent.author_id,n.author_id)))
    AND (e.kind<>'note.liked' OR EXISTS(
      SELECT 1 FROM community_likes l WHERE l.note_id=n.id AND l.user_id=e.actor_id::text))
    AND (e.kind<>'note.rated' OR EXISTS(
      SELECT 1 FROM community_ratings r WHERE r.note_id=n.id AND r.user_id=e.actor_id::text))
  UNION ALL
  SELECT e.id,e.recipient_id,
    NULL::text,NULL::text,NULL::jsonb
  FROM notification_entries e WHERE e.kind='creator.followed' AND e.resource_id=e.actor_id::text
    AND EXISTS(SELECT 1 FROM community_follows f WHERE f.follower_id=e.actor_id::text
      AND f.creator_id=e.recipient_id::text)
`
