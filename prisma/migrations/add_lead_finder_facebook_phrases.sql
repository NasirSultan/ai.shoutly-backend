-- Lead Finder: one AI buyer phrase per keyword, searched on Facebook in turns.
-- Additive only (one new column), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_facebook_phrases.sql --schema prisma/schema.prisma

ALTER TABLE "lead_finder_search_profiles" ADD COLUMN IF NOT EXISTS "facebookPhrases" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
