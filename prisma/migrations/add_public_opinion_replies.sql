-- Public opinion: AI-drafted replies, one per user and post. Additive only. Run before deploying the code.
-- Run with: npx prisma db execute --file prisma/migrations/add_public_opinion_replies.sql --schema prisma/schema.prisma
CREATE TABLE IF NOT EXISTS "public_opinion_replies" (
  "postId"      TEXT NOT NULL REFERENCES "public_opinion_posts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId"      TEXT NOT NULL,
  "reply"       TEXT NOT NULL,
  "generations" INTEGER NOT NULL DEFAULT 1,
  "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("postId", "userId")
);
CREATE INDEX IF NOT EXISTS "public_opinion_replies_userId_generatedAt_idx" ON "public_opinion_replies" ("userId", "generatedAt");
