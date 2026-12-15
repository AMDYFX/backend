ALTER TABLE publishers ADD COLUMN IF NOT EXISTS storage_quota_bytes integer NOT NULL DEFAULT 2147483647;
--> statement-breakpoint
ALTER TABLE moderation_events ADD COLUMN IF NOT EXISTS metadata jsonb;
--> statement-breakpoint
ALTER TABLE resources ADD COLUMN IF NOT EXISTS verification_generation integer NOT NULL DEFAULT 0;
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
