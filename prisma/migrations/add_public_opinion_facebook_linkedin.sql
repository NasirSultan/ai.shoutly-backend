-- Public opinion search on Facebook and LinkedIn. Additive only: 2 new columns. Run before deploying the code.
-- Run with: npx prisma db execute --file prisma/migrations/add_public_opinion_facebook_linkedin.sql --schema prisma/schema.prisma
ALTER TABLE "public_opinion_searches" ADD COLUMN IF NOT EXISTS "facebookTerms" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "public_opinion_searches" ADD COLUMN IF NOT EXISTS "linkedinTerms" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
