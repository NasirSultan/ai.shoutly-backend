-- Lead Finder: posts our team picked for one customer ("Picked by our team").
-- Additive only (one new table), safe to run more than once.
-- Run this BEFORE the code is deployed, or Lead Finder requests will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_lead_finder_team_picks.sql --schema prisma/schema.prisma

CREATE TABLE IF NOT EXISTS "lead_finder_team_picks" (
  "userId"    TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "rawPostId" TEXT NOT NULL REFERENCES "lead_finder_raw_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "topics"    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("userId", "rawPostId")
);
