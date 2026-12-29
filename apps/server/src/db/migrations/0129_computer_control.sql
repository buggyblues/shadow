ALTER TABLE cloud_computers
 ADD COLUMN workspace_id uuid,
 ADD COLUMN hosting_id uuid REFERENCES cloud_hostings(id),
 ADD COLUMN seed_revision integer,
 ADD COLUMN request_key text,
 ADD COLUMN request_digest text,
 ADD CONSTRAINT computer_workspace_unique UNIQUE(user_id,workspace_id),
 ADD CONSTRAINT computer_request_unique UNIQUE(user_id,request_key),
 ADD CONSTRAINT computer_host_unique UNIQUE(hosting_id),
 ADD CONSTRAINT computer_resource_shape CHECK (
   (workspace_id IS NULL AND request_key IS NULL AND request_digest IS NULL AND hosting_id IS NULL)
   OR (workspace_id IS NOT NULL AND current_deployment_id IS NULL AND request_key IS NOT NULL AND request_digest IS NOT NULL)
 ),
 ADD CONSTRAINT computer_seed_pair CHECK ((hosting_id IS NULL) = (seed_revision IS NULL) AND seed_revision > 0);
