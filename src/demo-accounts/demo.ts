import { prisma } from '../lib/prisma'

// Rules for demo accounts (User.isDemo). Normal users never reach this code:
// callers check `isDemo` first.

export const DEMO_DAYS = 3
/** Most leads a demo account ever gets, from its one search. */
export const DEMO_MAX_LEADS = 2
/** Demo logins use made-up addresses on this domain, so nothing is ever emailed to them. */
export const DEMO_EMAIL_DOMAIN = 'demo.shoutlyai.com'
export const DEMO_EXPIRED_MESSAGE = 'This demo account has expired. Please contact us to continue.'
export const DEMO_SEARCH_USED_MESSAGE =
  'Your demo includes one lead search and it has been used. Upgrade to get new leads every day.'

export interface DemoFields {
  isDemo?: boolean
  demoExpiresAt?: Date | null
}

export function isDemoExpired(user: DemoFields, now = Date.now()): boolean {
  return !!user.isDemo && !!user.demoExpiresAt && user.demoExpiresAt.getTime() <= now
}

export const isDemoEmail = (email: string) => email.toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`)

/** When the demo's one search finished; null = not used yet. */
export async function readDemoSearchedAt(userId: string): Promise<Date | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { demoSearchedAt: true } })
  return user?.demoSearchedAt ?? null
}

/** Kept in the database, not Redis: the one search must stay used. Only the first call counts. */
export async function recordDemoSearch(userId: string, at = new Date()): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId, isDemo: true, demoSearchedAt: null },
    data: { demoSearchedAt: at },
  })
}
