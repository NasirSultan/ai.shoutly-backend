-- Lead Finder: LinkedIn and X as lead sources, next to Reddit and Facebook.
-- Additive only (two new enum values), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Once the new code has run, search profiles contain these values: code older
-- than this migration can't read them, so to switch a platform off use
-- LEAD_FINDER_PLATFORMS instead of rolling the code back.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_linkedin_x.sql --schema prisma/schema.prisma

ALTER TYPE "LeadPlatform" ADD VALUE IF NOT EXISTS 'LINKEDIN';
ALTER TYPE "LeadPlatform" ADD VALUE IF NOT EXISTS 'X';
