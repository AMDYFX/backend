ALTER TABLE "webhook_outbox" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_webhook_outbox_status_failed" ON "webhook_outbox" USING btree ("status","failed_at");
