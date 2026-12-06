-- Lead Finder: location-aware leads. The business sets its country, state,
-- city and how far it serves; posts get the place the AI read from them; each
-- lead stores how its place compares with the business location.
-- Additive only (two enums, new nullable/defaulted columns, one index), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_location.sql --schema prisma/schema.prisma

DO $$ BEGIN
  CREATE TYPE "LeadArea" AS ENUM ('NEARBY', 'STATE', 'COUNTRY', 'WORLDWIDE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "LeadLocationMatch" AS ENUM ('NEARBY', 'STATE', 'COUNTRY', 'UNKNOWN', 'OUTSIDE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "country" TEXT;
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "state" TEXT;
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "city" TEXT;
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "area" "LeadArea" NOT NULL DEFAULT 'WORLDWIDE';
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "localSubreddits" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "placeNames" JSONB;

ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "placeCity" TEXT;
ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "placeState" TEXT;
ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "placeCountry" TEXT;

ALTER TABLE "lead_finder_leads" ADD COLUMN IF NOT EXISTS "locationMatch" "LeadLocationMatch" NOT NULL DEFAULT 'UNKNOWN';
CREATE INDEX IF NOT EXISTS "lead_finder_leads_userId_locationMatch_idx" ON "lead_finder_leads" ("userId", "locationMatch");
