import { RedisService } from '../common/redis/redis.service'
import { readDemoSearchedAt } from '../demo-accounts/demo'
import { DailySearchState, readDailySearch } from './daily-search'
import { LeadFinderUser } from './lead-finder-access'
import { leadsLeftToday } from './lead-limit'

/** Whether "Get leads" is available: one search ever for a demo account, the normal rules for everyone else. */
export async function readSearchState(redis: RedisService, user: LeadFinderUser): Promise<DailySearchState> {
  if (!user.isDemo) return readDailySearch(redis, user.id, await leadsLeftToday(user))
  const searchedAt = await readDemoSearchedAt(user.id)
  return {
    lastSearchedAt: searchedAt?.toISOString() ?? null,
    searchesLeftToday: searchedAt ? 0 : 1,
    searchReason: searchedAt ? null : 'first',
    searchBlockedBy: searchedAt ? 'searches' : null,
    nextSearchAt: null,
    lastAutoSearchAt: null,
    // Demo accounts are left out of the automatic searches.
    nextAutoSearchAt: null,
  }
}
