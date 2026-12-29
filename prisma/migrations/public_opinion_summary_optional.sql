-- Public opinion: the AI no longer writes a summary per post (the real text is shown). Old rows keep theirs.
-- Run with: npx prisma db execute --file prisma/migrations/public_opinion_summary_optional.sql --schema prisma/schema.prisma
ALTER TABLE "public_opinion_posts" ALTER COLUMN "summary" DROP NOT NULL;
