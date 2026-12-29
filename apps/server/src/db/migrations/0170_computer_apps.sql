-- The computer is provenance, never the runtime, route or credential boundary.
-- A destroyed computer keeps its inventory ID. Releases live independently.
CREATE TABLE cloud_computer_apps (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  computer_id uuid NOT NULL REFERENCES cloud_computers(id),
  source_name text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 50),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  phase text NOT NULL CHECK (phase IN ('publishing','online','offline','failed','stopping','deleting')),
  audience text NOT NULL DEFAULT 'private' CHECK (audience IN ('private','project','public')),
  project_key text,
  access_epoch integer NOT NULL DEFAULT 1,
  current_release jsonb,
  history jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_array_length(history) <= 4),
  environment jsonb,
  pending jsonb,
  issue text,
  alias text,
  challenge text,
  verified_until timestamptz,
  check_at timestamptz DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((audience='project')=(project_key IS NOT NULL)),
  CHECK ((pending IS NOT NULL)=(phase IN ('publishing','stopping','deleting'))),
  CHECK (phase<>'online' OR current_release IS NOT NULL),
  CHECK (environment IS NULL OR (environment ? 'names' AND environment ? 'data'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX computer_app_name ON cloud_computer_apps(computer_id,lower(name));
CREATE INDEX computer_app_owner ON cloud_computer_apps(user_id,computer_id,created_at DESC,id);
CREATE UNIQUE INDEX computer_app_alias ON cloud_computer_apps(alias) WHERE verified_until IS NOT NULL;
CREATE INDEX computer_app_dispatch ON cloud_computer_apps(check_at) WHERE pending IS NOT NULL;
--> statement-breakpoint
-- Only the accepted receipt survives deletion. It cannot recreate a service.
CREATE TABLE cloud_app_receipts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  app_id uuid NOT NULL,
  generation integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id,request_id)
);
--> statement-breakpoint
-- One-use exchange tokens and host-specific browser sessions. No account
-- cookies, project tokens or application secrets reach the guest.
CREATE TABLE cloud_app_visits (
  digest text PRIMARY KEY,
  app_id uuid NOT NULL REFERENCES cloud_computer_apps(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  epoch integer NOT NULL,
  host text NOT NULL,
  exchanged boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL
);
CREATE INDEX computer_app_visits_expiry ON cloud_app_visits(expires_at);
CREATE INDEX computer_app_visits_target ON cloud_app_visits(app_id);
