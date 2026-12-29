CREATE TABLE "account_signin_challenges" (
  "digest" text PRIMARY KEY,
  "purpose" text NOT NULL,
  "sealed" text NOT NULL,
  "expires_at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_signin_expiry" ON "account_signin_challenges" ("expires_at");
--> statement-breakpoint
CREATE INDEX "account_signin_purpose" ON "account_signin_challenges" ("purpose", "expires_at");
