-- Use only the original public identity snapshot. A later private upload,
-- owner change or replaced icon cannot acquire a public address by accident.
UPDATE servers s
 SET icon_url='/api/avatars/' || a.id::text
 FROM account_avatars a
 WHERE a.legacy_source='space' AND a.legacy_subject=s.id AND s.owner_id=a.user_id
 AND a.content_ref=regexp_replace(s.icon_url, '^/api/media/avatar/', '/');
