-- Admin switch per account: false = Lead Finder uses only saved posts, never Apify.
-- Additive only. Run with: npx prisma db execute --file <this file> --schema prisma/schema.prisma
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "leadFinderUseApify" BOOLEAN NOT NULL DEFAULT true;
