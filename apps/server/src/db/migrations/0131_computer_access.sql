CREATE TABLE cloud_access_tickets (
 digest text PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
 lease_token uuid NOT NULL,
 generation integer NOT NULL,
 mode text NOT NULL CHECK(mode IN ('terminal','files','desktop','port','preview')),
 port integer,
 expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX cloud_access_expiry ON cloud_access_tickets(expires_at);
