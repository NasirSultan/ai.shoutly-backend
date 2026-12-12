import { RedisService } from '../common/redis/redis.service'
import { nextRunAt } from './auto-search-schedule'

// Leads are found automatically at 9 AM and 9 PM IST (LeadFinderAutoSearchService).
// "Get leads" is only for when that hasn't worked for the user:
//  - their first search (nothing found for them yet), or
//  - the last automatic search failed for them, or
//  - an automatic search was missed (e.g. the server was down).
// Admins can always search. A failed manual search doesn't count, so the user
// can try again until one succeeds.

/** When the user's last successful manual search finished. No expiry. */
const lastSearchKey = (userId: string) => `lf:lastsearch:${userId}`
/** The user's last automatic search: { at, ok }. No expiry. */
const autoRunKey = (userId: string) => `lf:autorun:${userId}`

/** Longer than the 12 hours between runs, plus room for a long run. */
const MISSED_RUN_MS = 14 * 3_600_000

export interface AutoRun {
  at: string
  ok: boolean
}

export interface DailySearchState {
  /** Last time leads were searched for the user, manual or automatic */
  lastSearchedAt: string | null
  /** 1 = "Get leads" can be used now, 0 = leads update automatically, null = no limit (admin) */
  searchesLeftToday: number | null
  /** Why "Get leads" is available: first search, or the automatic search failed or was missed */
  searchReason: 'first' | 'auto-failed' | null
  lastAutoSearchAt: string | null
  /** null = no automatic searches (demo accounts) */
  nextAutoSearchAt: string | null
}

/**
 * Local testing only: LEAD_FINDER_UNLIMITED_SEARCHES=true lifts the search
 * limit and the 10-new-leads-a-run cap for everyone on this server.
 * Never set it in production.
 */
export const unlimitedSearches = () => process.env.LEAD_FINDER_UNLIMITED_SEARCHES === 'true'

const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0)

/** Whether "Get leads" is available. Pure, for tests. */
export function searchState(
  lastManual: string | null,
  auto: AutoRun | null,
  isAdmin: boolean,
  now = Date.now(),
): DailySearchState {
  const lastOk = Math.max(time(lastManual), auto?.ok ? time(auto.at) : 0)
  const lastSearchedAt = lastOk ? new Date(lastOk).toISOString() : null
  const base = { lastSearchedAt, lastAutoSearchAt: auto?.at ?? null, nextAutoSearchAt: nextRunAt(now).toISOString() }
  if (isAdmin || unlimitedSearches()) return { ...base, searchesLeftToday: null, searchReason: null }
  if (!lastOk) return { ...base, searchesLeftToday: 1, searchReason: 'first' }
  const autoFailed = !!auto && !auto.ok && time(auto.at) > time(lastManual)
  const missed = now - lastOk > MISSED_RUN_MS
  if (autoFailed || missed) return { ...base, searchesLeftToday: 1, searchReason: 'auto-failed' }
  return { ...base, searchesLeftToday: 0, searchReason: null }
}

/** Fails open: if Redis is down the search is allowed rather than blocking everyone. */
export async function readDailySearch(redis: RedisService, userId: string, isAdmin: boolean): Promise<DailySearchState> {
  let lastManual: string | null = null
  let auto: AutoRun | null = null
  try {
    const client = redis.getClient()
    const [manual, autoValue] = await Promise.all([client.get(lastSearchKey(userId)), client.get(autoRunKey(userId))])
    lastManual = manual ? String(manual) : null
    auto = autoValue ? (JSON.parse(String(autoValue)) as AutoRun) : null
  } catch {
    return { ...searchState(null, null, isAdmin), searchesLeftToday: isAdmin || unlimitedSearches() ? null : 1 }
  }
  return searchState(lastManual, auto, isAdmin)
}

/** Called only when a manual search succeeded. */
export async function recordDailySearch(redis: RedisService, userId: string, at = new Date()): Promise<string> {
  const iso = at.toISOString()
  try {
    await redis.getClient().set(lastSearchKey(userId), iso)
  } catch {
    // The limit fails open; the search itself already succeeded.
  }
  return iso
}

/** The user's last automatic search and last manual one. null = none, or Redis is down. */
export async function readSearchTimes(
  redis: RedisService,
  userId: string,
): Promise<{ auto: AutoRun | null; lastManual: string | null } | null> {
  try {
    const client = redis.getClient()
    const [manual, autoValue] = await Promise.all([client.get(lastSearchKey(userId)), client.get(autoRunKey(userId))])
    return { lastManual: manual ? String(manual) : null, auto: autoValue ? (JSON.parse(String(autoValue)) as AutoRun) : null }
  } catch {
    return null
  }
}

/** Called by the automatic search for each user it ran for. */
export async function recordAutoRun(redis: RedisService, userId: string, ok: boolean, at = new Date()): Promise<void> {
  try {
    await redis.getClient().set(autoRunKey(userId), JSON.stringify({ at: at.toISOString(), ok } satisfies AutoRun))
  } catch {
    // Without the record the button may show; that is the safe side.
  }
}

/**
 * A search still running in the background. Kept so it is counted even if
 * the user closes the page before it finishes (nobody is polling then).
 */
const pendingSearchKey = (userId: string) => `lf:pendingsearch:${userId}`

export interface PendingSearch {
  jobIds: string[]
  startedAt: string
}

export async function setPendingSearch(redis: RedisService, userId: string, jobIds: string[]): Promise<void> {
  try {
    const value: PendingSearch = { jobIds, startedAt: new Date().toISOString() }
    await redis.getClient().set(pendingSearchKey(userId), JSON.stringify(value), { EX: 2 * 24 * 60 * 60 })
  } catch {
    // Fails open, like the limit itself.
  }
}

/** The user's current search, without marking it as counted. */
export async function readPendingSearch(redis: RedisService, userId: string): Promise<PendingSearch | null> {
  try {
    const value = await redis.getClient().get(pendingSearchKey(userId))
    return value ? (JSON.parse(String(value)) as PendingSearch) : null
  } catch {
    return null
  }
}

export async function takePendingSearch(redis: RedisService, userId: string): Promise<PendingSearch | null> {
  try {
    const client = redis.getClient()
    const value = await client.get(pendingSearchKey(userId))
    if (!value) return null
    await client.del(pendingSearchKey(userId))
    return JSON.parse(String(value)) as PendingSearch
  } catch {
    return null
  }
}
