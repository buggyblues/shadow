-- One immutable release per upload. The community only consumes the versioned
-- projection below; neither a private workspace nor an object key is published.
CREATE TABLE hosted_apps (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
 kind text NOT NULL CHECK (kind IN ('game','app')),
 description text NOT NULL CHECK (char_length(description)<=500),
 width integer NOT NULL CHECK (width BETWEEN 160 AND 4096),
 height integer NOT NULL CHECK (height BETWEEN 160 AND 4096),
 entry text NOT NULL CHECK (char_length(entry) BETWEEN 1 AND 512),
 visibility text NOT NULL DEFAULT 'private'
   CHECK (visibility='private' OR (kind='game' AND visibility='community')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 revoked_at timestamptz,
 UNIQUE (id,user_id)
);
--> statement-breakpoint
CREATE INDEX hosted_apps_owner ON hosted_apps(user_id,id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE hosted_app_objects (
 release_id uuid PRIMARY KEY,
 user_id uuid NOT NULL,
 manifest jsonb NOT NULL CHECK (jsonb_array_length(manifest->'entries') BETWEEN 1 AND 128),
 FOREIGN KEY (release_id,user_id) REFERENCES hosted_apps(id,user_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX hosted_app_object_owner ON hosted_app_objects(user_id);
--> statement-breakpoint
CREATE TRIGGER hosted_app_accounting
AFTER INSERT OR DELETE OR UPDATE OF user_id,manifest ON hosted_app_objects
FOR EACH ROW EXECUTE FUNCTION account_workspace_revision();
--> statement-breakpoint
CREATE FUNCTION hosted_app_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
 IF OLD.revoked_at IS NOT NULL OR
    (to_jsonb(NEW)-'visibility'-'revoked_at') IS DISTINCT FROM
    (to_jsonb(OLD)-'visibility'-'revoked_at') OR
    (OLD.visibility='community' AND NEW.visibility<>'community') THEN
   RAISE EXCEPTION 'Immutable hosted app release';
 END IF;
 IF NEW.revoked_at IS NOT NULL THEN
   DELETE FROM hosted_app_objects WHERE release_id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER hosted_app_updates BEFORE UPDATE ON hosted_apps
FOR EACH ROW EXECUTE FUNCTION hosted_app_transition();
--> statement-breakpoint
CREATE VIEW hosted_app_publications_v1 WITH (security_barrier=true) AS
 SELECT a.id,a.user_id AS owner_id,a.title,a.kind,a.description,a.width,a.height,
   a.entry,a.visibility,a.created_at,a.revoked_at,
   '/api/v1/hosted-apps/' || a.id::text || '/play' AS play_path
 FROM hosted_apps a
 WHERE a.revoked_at IS NOT NULL OR EXISTS
   (SELECT 1 FROM hosted_app_objects o WHERE o.release_id=a.id AND o.user_id=a.user_id);
