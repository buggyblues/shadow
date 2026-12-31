-- Only the merchant may choose an upload. The buyer references a sale,
-- never a path, a digest or the seller's editable workspace.
CREATE TABLE shop_files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 upload_key varchar(200) NOT NULL,
 filename text NOT NULL,
 size integer NOT NULL CHECK (size > 0 AND size <= 67108864),
 manifest jsonb NOT NULL CHECK (jsonb_array_length(manifest->'entries')=1),
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT shop_file_upload UNIQUE (shop_id, user_id, upload_key)
);
--> statement-breakpoint
CREATE INDEX shop_file_owner ON shop_files(user_id);
--> statement-breakpoint
CREATE INDEX shop_file_listing ON shop_files(shop_id,created_at,id);
--> statement-breakpoint
CREATE TRIGGER shop_file_accounting
AFTER INSERT OR DELETE OR UPDATE OF user_id, manifest ON shop_files
FOR EACH ROW EXECUTE FUNCTION account_workspace_revision();
