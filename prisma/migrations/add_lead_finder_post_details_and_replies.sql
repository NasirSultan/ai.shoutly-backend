-- Lead Finder: show posts like the platform does (poster photo, profile link,
-- post image) and keep the AI-written reply a user asked for on their lead.
-- Additive only (five new nullable columns), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_post_details_and_replies.sql --schema prisma/schema.prisma

ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "authorAvatar" TEXT;
ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "authorUrl" TEXT;
ALTER TABLE "lead_finder_raw_posts" ADD COLUMN IF NOT EXISTS "imageUrl" TEXT;

ALTER TABLE "lead_finder_leads" ADD COLUMN IF NOT EXISTS "reply" TEXT;
ALTER TABLE "lead_finder_leads" ADD COLUMN IF NOT EXISTS "replyGeneratedAt" TIMESTAMP(3);
