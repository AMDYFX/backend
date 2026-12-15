DO $$ BEGIN
  CREATE TYPE resource_scan_status AS ENUM ('pending','clean','infected');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
ALTER TABLE resources ADD COLUMN IF NOT EXISTS scan_status resource_scan_status NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS size_bytes integer CHECK (size_bytes IS NULL OR size_bytes >= 0);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_resources_catalog_filter_sort ON resources(listed, verification_status, created_at);
--> statement-breakpoint
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS model text, ADD COLUMN IF NOT EXISTS prompt_version text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verifications_model_prompt_version ON verifications(model, prompt_version);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS catalog_version (
 id text PRIMARY KEY DEFAULT 'global', version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS resource_scan_jobs (
 id text PRIMARY KEY, resource_id text NOT NULL CONSTRAINT resource_scan_jobs_resource_id_unique UNIQUE REFERENCES resources(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0), last_error text,
 next_attempt_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_resource_scan_jobs_status_next ON resource_scan_jobs(status, next_attempt_at);
--> statement-breakpoint
INSERT INTO resource_scan_jobs (id, resource_id)
SELECT gen_random_uuid()::text, id FROM resources WHERE storage_path IS NOT NULL AND scan_status='pending'
ON CONFLICT (resource_id) DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS storage_reservations (
 id text PRIMARY KEY, publisher_id text NOT NULL REFERENCES publishers(id),
 resource_id text REFERENCES resources(id), bytes integer NOT NULL CHECK (bytes > 0),
 status text NOT NULL DEFAULT 'reserved', created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_storage_reservations_publisher_status ON storage_reservations(publisher_id, status);

--> statement-breakpoint
-- Purchase snapshot columns (receipt terms frozen at purchase time).
-- Existing rows keep receipt_version = NULL: they are legacy receipts and are
-- deliberately NOT back-filled from current resource state, which may have
-- changed since the purchase.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "receipt_version" integer;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "network" text;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "asset" text;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "resource_title" text;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "resource_type" text;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "resource_content_hash" text;

--> statement-breakpoint
ALTER TYPE "verification_status" ADD VALUE IF NOT EXISTS 'review_required';
--> statement-breakpoint
ALTER TABLE "verifications" ADD COLUMN IF NOT EXISTS "input_contract_version" text;

--> statement-breakpoint
-- Indexes backing GET /admin/payments/exceptions (settlement / delivery
-- reconciliation filters, oldest-first).
CREATE INDEX IF NOT EXISTS "idx_payments_status_paid_at"
  ON "payments" ("status", "paid_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_payments_delivery_status_paid_at"
  ON "payments" ("delivery_status", "paid_at");

--> statement-breakpoint
ALTER TABLE publishers ADD COLUMN IF NOT EXISTS storage_quota_bytes integer NOT NULL DEFAULT 2147483647;
--> statement-breakpoint
ALTER TABLE moderation_events ADD COLUMN IF NOT EXISTS metadata jsonb;
--> statement-breakpoint
ALTER TABLE resources ADD COLUMN IF NOT EXISTS verification_generation integer NOT NULL DEFAULT 0 CHECK (verification_generation >= 0);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS publisher_storage_usage (
  publisher_id text PRIMARY KEY REFERENCES publishers(id),
  reserved_bytes integer NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  used_bytes integer NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO publisher_storage_usage (publisher_id, used_bytes)
SELECT publisher_id, sum(coalesce(size_bytes, 0)) FROM resources
WHERE storage_path IS NOT NULL GROUP BY publisher_id ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS verification_spend_budget (
  budget_date text PRIMARY KEY,
  reserved_spend text NOT NULL DEFAULT '0' CHECK (reserved_spend::numeric >= 0),
  consumed_spend text NOT NULL DEFAULT '0' CHECK (consumed_spend::numeric >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
