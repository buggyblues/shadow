ALTER TABLE cloud_computers ADD COLUMN agent_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE cloud_harness_leases ADD COLUMN runtime_owner uuid;
--> statement-breakpoint
CREATE TABLE cloud_agent_turns (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 client_id uuid NOT NULL,
 origin text NOT NULL CHECK(origin IN ('project','studio','im','schedule','webhook')),
 input text NOT NULL,
 revision integer NOT NULL CHECK(revision>0),
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','saving','completed','failed','cancelled','interrupted')),
 claim_id uuid,
 lease uuid,
 started_at timestamptz,
 generation integer NOT NULL DEFAULT 0,
 event_seq integer NOT NULL DEFAULT 0,
 event_digest text,
 reply text NOT NULL DEFAULT '',
 activity text NOT NULL DEFAULT '',
 checkpoint integer,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(computer_id,client_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_one_claim ON cloud_agent_turns(computer_id) WHERE status IN ('running','saving');
--> statement-breakpoint
CREATE UNIQUE INDEX agent_claim_receipt ON cloud_agent_turns(computer_id,claim_id);
--> statement-breakpoint
CREATE INDEX agent_queue ON cloud_agent_turns(computer_id,created_at,id);
