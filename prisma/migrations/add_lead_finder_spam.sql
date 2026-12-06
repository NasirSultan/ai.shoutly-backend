-- Lead Finder: possible spam and repeat posts (src/lead-finder/spam.ts).
-- Additive only, safe to run more than once.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run before deploying the code that uses it:
--   npx prisma db execute --file prisma/migrations/add_lead_finder_spam.sql --schema prisma/schema.prisma
-- Then, once, merge copies already stored (dry run first):
--   npx ts-node --transpile-only scripts/lead-finder-dedupe-backfill.ts
--   npx ts-node --transpile-only scripts/lead-finder-dedupe-backfill.ts --apply

ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "aiSpam" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "spamReason" TEXT;

-- Copies of a post are looked up by dedupeKey (spam check, "posted 3 times").
CREATE INDEX IF NOT EXISTS "lead_finder_raw_posts_dedupeKey_idx" ON "lead_finder_raw_posts" ("dedupeKey");
