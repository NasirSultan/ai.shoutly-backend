-- New role: POLITICAL_USER (sees only the public opinion module). Additive only.
-- Run with: npx prisma db execute --file prisma/migrations/add_political_user_role.sql --schema prisma/schema.prisma
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'POLITICAL_USER';
