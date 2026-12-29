-- Session and profile extensions only. The account, password, device and
-- revocation record remain users and user_sessions.
CREATE TABLE account_browser_sessions (
  session_id uuid PRIMARY KEY REFERENCES user_sessions(id) ON DELETE CASCADE,
  digest text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX account_browser_expiry ON account_browser_sessions(expires_at);
--> statement-breakpoint
CREATE TABLE account_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  handle text NOT NULL UNIQUE,
  bio text NOT NULL DEFAULT '',
  tags jsonb NOT NULL DEFAULT '[]',
  links jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT now()
);
