-- Only the credential issuer can write this table. No token from editable
-- configuration proves its original lifetime, owner and bot together.
CREATE TABLE agent_credentials (
 agent_id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 digest varchar(64) NOT NULL,
 issued_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 CONSTRAINT agent_credential_bounds CHECK (
   expires_at > issued_at AND digest ~ '^[a-f0-9]{64}$' AND owner_id <> user_id
 )
);
--> statement-breakpoint
CREATE INDEX agent_credentials_owner_idx ON agent_credentials(owner_id);
--> statement-breakpoint
UPDATE agents SET config=config-ARRAY['lastToken','lastTokenHash','lastTokenIssuedAt','credentialRevokedAt']
 WHERE config ?| ARRAY['lastToken','lastTokenHash','lastTokenIssuedAt','credentialRevokedAt'];
--> statement-breakpoint
ALTER TABLE agents ADD CONSTRAINT agents_config_no_credentials CHECK (
 NOT (config ?| ARRAY['lastToken','lastTokenHash','lastTokenIssuedAt','credentialRevokedAt'])
);
