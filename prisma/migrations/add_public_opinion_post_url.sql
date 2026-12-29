-- Public opinion: keep the original post link for a "View post" button. Additive only.
-- Run with: npx prisma db execute --file prisma/migrations/add_public_opinion_post_url.sql --schema prisma/schema.prisma
ALTER TABLE "public_opinion_posts" ADD COLUMN IF NOT EXISTS "url" TEXT;
