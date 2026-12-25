import { NotFoundException } from '@nestjs/common'
import { prisma } from '../lib/prisma'

/**
 * Admin switch per account (User.leadFinderUseApify). Off: the account's
 * searches, manual and automatic, use only saved posts and never call Apify,
 * and still take as long as a real search (APIFY_OFF_WAIT_*).
 */
export const APIFY_OFF_WAIT_MIN_SECONDS = 45
export const APIFY_OFF_WAIT_MAX_SECONDS = 75

/** True unless an admin turned Apify off for this user. */
export async function usesApify(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { leadFinderUseApify: true } })
  return user?.leadFinderUseApify !== false
}

export async function readApifySwitch(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, leadFinderUseApify: true } })
  if (!user) throw new NotFoundException('User not found')
  return { userId: user.id, email: user.email, useApify: user.leadFinderUseApify }
}

export async function setApifySwitch(userId: string, useApify: boolean) {
  await readApifySwitch(userId)
  const user = await prisma.user.update({
    where: { id: userId },
    data: { leadFinderUseApify: useApify },
    select: { id: true, email: true, leadFinderUseApify: true },
  })
  return { userId: user.id, email: user.email, useApify: user.leadFinderUseApify }
}
