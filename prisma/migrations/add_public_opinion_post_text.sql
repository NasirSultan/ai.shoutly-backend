-- Public opinion: keep the real post text (and the post it answers or quotes). Additive only.
-- Run with: npx prisma db execute --file prisma/migrations/add_public_opinion_post_text.sql --schema prisma/schema.prisma
ALTER TABLE "public_opinion_posts" ADD COLUMN IF NOT EXISTS "text" TEXT;
ALTER TABLE "public_opinion_posts" ADD COLUMN IF NOT EXISTS "context" TEXT;
