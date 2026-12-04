-- Lead Finder: strict accounts only get posts whose author asks for the thing itself.
-- Additive only (two new columns), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_strict.sql --schema prisma/schema.prisma

ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "directRequest" BOOLEAN;
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "strict" BOOLEAN NOT NULL DEFAULT false;
