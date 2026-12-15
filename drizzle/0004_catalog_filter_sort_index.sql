ALTER TABLE "resources" ADD COLUMN IF NOT EXISTS "tags" text[];
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_resources_tags_gin" ON "resources" USING gin ("tags");--> statement-breakpoint