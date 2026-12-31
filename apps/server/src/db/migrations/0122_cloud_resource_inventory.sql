CREATE TABLE "cloud_computers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "public_id" text NOT NULL,
  "current_deployment_id" uuid REFERENCES "cloud_deployments"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "cloud_computers_user_public_unique" UNIQUE ("user_id", "public_id"),
  CONSTRAINT "cloud_computers_current_deployment_unique" UNIQUE ("current_deployment_id")
);
--> statement-breakpoint
CREATE TABLE "cloud_workspaces" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "computer_id" uuid NOT NULL REFERENCES "cloud_computers"("id") ON DELETE CASCADE,
  "agent_id" text NOT NULL,
  "cluster_key" text NOT NULL,
  "namespace" text NOT NULL,
  "pvc_name" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "cloud_workspaces_computer_agent_unique" UNIQUE ("computer_id", "agent_id"),
  CONSTRAINT "cloud_workspaces_volume_unique" UNIQUE ("cluster_key", "namespace", "pvc_name"),
  CONSTRAINT "cloud_workspaces_binding_unique" UNIQUE ("computer_id", "agent_id", "id")
);
--> statement-breakpoint
CREATE TABLE "cloud_sandboxes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "computer_id" uuid NOT NULL REFERENCES "cloud_computers"("id") ON DELETE CASCADE,
  "deployment_id" uuid REFERENCES "cloud_deployments"("id") ON DELETE SET NULL,
  "agent_id" text NOT NULL,
  "workspace_id" uuid,
  "backend" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "cloud_sandboxes_deployment_agent_unique" UNIQUE ("deployment_id", "agent_id"),
  CONSTRAINT "cloud_sandboxes_workspace_fk" FOREIGN KEY ("computer_id", "agent_id", "workspace_id")
    REFERENCES "cloud_workspaces" ("computer_id", "agent_id", "id")
);
