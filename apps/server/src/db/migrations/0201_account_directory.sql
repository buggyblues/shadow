-- Never pick an owner or transfer data when two human accounts share a
-- canonical sign-in address. Resolve any such records before this migration.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE NOT is_bot GROUP BY lower(btrim(email)) HAVING count(*)>1)
    THEN RAISE EXCEPTION 'AMBIGUOUS_ACCOUNT_EMAIL'; END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX users_login_address ON users (lower(btrim(email))) WHERE NOT is_bot;
--> statement-breakpoint
-- A user ID is the identity. A public handle is a mutable profile field.
-- Preserve every assigned handle and never import a role or a balance.
CREATE FUNCTION provision_account_profile(who uuid, preferred text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF preferred ~ '^[a-z0-9][a-z0-9-]{2,31}$' THEN
    INSERT INTO account_profiles(user_id,handle) VALUES(who,preferred)
      ON CONFLICT DO NOTHING;
    IF FOUND THEN RETURN; END IF;
  END IF;
  INSERT INTO account_profiles(user_id,handle)
    VALUES(who,'user-' || left(replace(gen_random_uuid()::text,'-',''),24))
    ON CONFLICT (user_id) DO NOTHING;
END $$;
--> statement-breakpoint
CREATE FUNCTION on_account_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM provision_account_profile(NEW.id, lower(NEW.username));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER users_provision_account AFTER INSERT ON users FOR EACH ROW
  WHEN (NOT NEW.is_bot) EXECUTE FUNCTION on_account_created();
--> statement-breakpoint
DO $$
BEGIN
  PERFORM provision_account_profile(u.id,lower(u.username))
    FROM users u LEFT JOIN account_profiles p ON p.user_id=u.id
    WHERE NOT u.is_bot AND p.user_id IS NULL
    ORDER BY u.created_at,u.id;
END $$;
