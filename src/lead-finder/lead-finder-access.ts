import { ForbiddenException } from '@nestjs/common'
import { Plan } from '@prisma/client'
import { prisma } from '../lib/prisma'

export interface LeadFinderUser {
  id: string
  role?: string
  /** Demo account: one search ever, 2 leads at most (src/demo-accounts) */
  isDemo?: boolean
}

// Plans sold with Lead Finder. Starter is posting only; GROWTH is the legacy
// plan with Autopilot-level access.
const LEAD_FINDER_PLANS: Plan[] = [Plan.BUSINESS, Plan.AUTOPILOT, Plan.GROWTH]

export const LEAD_FINDER_UPGRADE_MESSAGE =
  'Lead Finder is available on the Business and Autopilot plans. Upgrade to find leads.'

// Needs an active, non-trial, unexpired subscription to one of the plans
// above. SUPERADMIN always has access.
export async function hasLeadFinderAccess(user: LeadFinderUser): Promise<boolean> {
  if (user.role === 'SUPERADMIN') return true
  const sub = await prisma.subscription.findFirst({
    where: { userId: user.id, isActive: true, isTrial: false, plan: { in: LEAD_FINDER_PLANS } },
    select: { expiresAt: true },
  })
  return !!sub && (!sub.expiresAt || sub.expiresAt.getTime() > Date.now())
}

export async function assertLeadFinderAccess(user: LeadFinderUser): Promise<void> {
  if (!(await hasLeadFinderAccess(user))) {
    throw new ForbiddenException(LEAD_FINDER_UPGRADE_MESSAGE)
  }
}
