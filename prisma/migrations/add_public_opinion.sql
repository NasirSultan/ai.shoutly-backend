-- Public opinion search (src/public-opinion). Additive only: new enum and 2 new tables.
-- Run with: npx prisma db execute --file prisma/migrations/add_public_opinion.sql --schema prisma/schema.prisma
DO $$ BEGIN
  CREATE TYPE "PublicOpinionStatus" AS ENUM ('RUNNING', 'DONE', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "public_opinion_searches" (
  "id"          TEXT PRIMARY KEY,
  "topic"       TEXT NOT NULL,
  "days"        INTEGER NOT NULL,
  "xQueries"    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "redditTerms" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status"      "PublicOpinionStatus" NOT NULL DEFAULT 'RUNNING',
  "counts"      JSONB,
  "error"       TEXT,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt"  TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS "public_opinion_searches_createdAt_idx" ON "public_opinion_searches" ("createdAt");

CREATE TABLE IF NOT EXISTS "public_opinion_posts" (
  "id"       TEXT PRIMARY KEY,
  "searchId" TEXT NOT NULL REFERENCES "public_opinion_searches" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "platform" TEXT NOT NULL,
  "view"     TEXT NOT NULL,
  "speaker"  TEXT NOT NULL,
  "subject"  TEXT NOT NULL,
  "summary"  TEXT NOT NULL,
  "postedAt" TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS "public_opinion_posts_searchId_view_idx" ON "public_opinion_posts" ("searchId", "view");
