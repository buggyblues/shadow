CREATE TABLE cloud_computer_private_homes (
  computer_id uuid PRIMARY KEY REFERENCES cloud_workstations(computer_id) ON DELETE CASCADE,
  sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 28 AND 33554432)
);
--> statement-breakpoint
REVOKE ALL ON cloud_computer_private_homes FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION erase_computer_private_home() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  DELETE FROM cloud_computer_private_homes WHERE computer_id=OLD.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER erase_computer_private_home AFTER UPDATE OF destroyed_at ON cloud_computers
FOR EACH ROW WHEN (NEW.destroyed_at IS NOT NULL) EXECUTE FUNCTION erase_computer_private_home();
