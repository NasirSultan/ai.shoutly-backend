import { LeadPlatform } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { DEMO_MAX_LEADS } from '../demo-accounts/demo'
import { currentDayStart } from './auto-search-schedule'
import { unlimitedSearches } from './daily-search'
import { LeadFinderUser } from './lead-finder-access'
import { leadFinderConfig } from './lead-finder.types'
import { visibleLeads } from './lead-selection'

/** The most new leads the user may get (admins too), and since when they are counted. */
export function leadLimit(user: LeadFinderUser): { max: number; since: Date } {
  // A demo's limit is for its whole life, not per day.
  if (user.isDemo) return { max: DEMO_MAX_LEADS, since: new Date(0) }
  // Local testing (LEAD_FINDER_UNLIMITED_SEARCHES) lifts the cap.
  return { max: unlimitedSearches() ? Infinity : leadFinderConfig().maxNewLeads, since: currentDayStart() }
}

/**
 * Platform of each lead the user got since `since` (normally 9 AM IST).
 * Possible spam and hidden leads don't use up the user's places.
 */
export async function newLeadsSince(userId: string, since: Date): Promise<LeadPlatform[]> {
  const leads = await prisma.finderLead.findMany({
    where: { AND: [visibleLeads(userId), { createdAt: { gte: since }, rawPost: { spamReason: null } }] },
    select: { rawPost: { select: { platform: true } } },
  })
  return leads.map((l) => l.rawPost.platform)
}

/** New leads the user can still get today. */
export async function leadsLeftToday(user: LeadFinderUser): Promise<number> {
  const { max, since } = leadLimit(user)
  return max === Infinity ? max : Math.max(max - (await newLeadsSince(user.id, since)).length, 0)
}
