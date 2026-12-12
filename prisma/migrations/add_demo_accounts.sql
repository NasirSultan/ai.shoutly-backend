-- Demo accounts: logins an admin creates for a client, valid for 3 days, with one lead search.
-- Additive only (three new columns on "User" and one index), safe to run more than once.
-- Existing users get "isDemo" = false, so nothing changes for them.
-- Run this BEFORE the code is deployed, or every login will fail.
-- Do NOT use `npx prisma db push` on the shared database (it would drop InstagramAccount).
-- Run: npx prisma db execute --file prisma/migrations/add_demo_accounts.sql --schema prisma/schema.prisma

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isDemo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "demoExpiresAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "demoSearchedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "User_isDemo_idx" ON "User"("isDemo");
