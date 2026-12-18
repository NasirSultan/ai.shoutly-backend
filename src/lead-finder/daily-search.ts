import { RedisService } from '../common/redis/redis.service'
import { autoSearchEnabled, currentDayStart, nextRunAt } from './auto-search-schedule'

// New leads come when the user searches ("Get leads"): up to 2 searches a day
// (9 AM to 9 AM IST), 6 hours apart, until the day's 10 new leads are found.
// Admins have no limits. A failed search doesn't count, so the user can
// try again.
export const SEARCHES_PER_DAY = 2
/** Searching again sooner finds mostly the same posts. */
export const SEARCH_GAP_MS = 6 * 3_600_000

const DAY_MS = 24 * 3_600_000

/** When the user's last successful manual search finished. No expiry. */
const lastSearchKey = (userId: string) => `lf:lastsearch:${userId}`
/** Times of the user's latest successful searches (JSON list). */
const searchTimesKey = (userId: string) => `lf:searches:${userId}`
/** The user's last automatic search: { at, ok }. No expiry. */
const autoRunKey = (userId: string) => `lf:autorun:${userId}`

export interface AutoRun {
  at: string
  ok: boolean
}

export interface DailySearchState {
  /** Last time leads were searched for the user, manual or automatic */
  lastSearchedAt: string | null
  /** Searches left today; 0 = none can start now (see nextSearchAt), null = no limit (admins) */
  searchesLeftToday: number | null
  /** 'first' = the user has never searched */
  searchReason: 'first' | null
  /** Why none can start now: the day's leads are found, its searches are used, or the last one was just now */
  searchBlockedBy: 'leads' | 'searches' | 'gap' | null
  /** When the user can search again; null = now (or never again, for a used demo) */
  nextSearchAt: string | null
  lastAutoSearchAt: string | null
  /** null = no automatic searches (paused, or a demo account) */
  nextAutoSearchAt: string | null
}

/**
 * Local testing only: LEAD_FINDER_UNLIMITED_SEARCHES=true lifts the search
 * limit and the 10-new-leads-a-day cap for everyone on this server.
 * Never set it in production.
 */
export const unlimitedSearches = () => process.env.LEAD_FINDER_UNLIMITED_SEARCHES === 'true'

const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0)

export interface SearchHistory {
  /** Times of the latest successful manual searches */
  searches: string[]
  lastManual: string | null
  auto: AutoRun | null
  /** New leads the user can still get today; Infinity = a user without limits (admins) */
  leadsLeft: number
}

/** Whether "Get leads" is available. Pure, for tests. */
export function searchState({ searches, lastManual, auto, leadsLeft }: SearchHistory, now = Date.now()): DailySearchState {
  const lastOk = Math.max(time(lastManual), auto?.ok ? time(auto.at) : 0)
  const base: DailySearchState = {
    lastSearchedAt: lastOk ? new Date(lastOk).toISOString() : null,
    searchesLeftToday: null,
    searchReason: lastOk ? null : 'first',
    searchBlockedBy: null,
    nextSearchAt: null,
    lastAutoSearchAt: auto?.at ?? null,
    nextAutoSearchAt: autoSearchEnabled() ? nextRunAt(now).toISOString() : null,
  }
  if (leadsLeft === Infinity) return base

  const dayStart = currentDayStart(now).getTime()
  const dayEnd = dayStart + DAY_MS
  const today = searches.map(time).filter((t) => t >= dayStart)
  const blocked = (searchBlockedBy: DailySearchState['searchBlockedBy'], until: number): DailySearchState => ({
    ...base,
    searchesLeftToday: 0,
    searchBlockedBy,
    nextSearchAt: new Date(until).toISOString(),
  })
  if (leadsLeft <= 0) return blocked('leads', dayEnd)
  if (today.length >= SEARCHES_PER_DAY) return blocked('searches', dayEnd)
  const gapEnds = today.length ? Math.max(...today) + SEARCH_GAP_MS : 0
  if (now < gapEnds) return blocked('gap', Math.min(gapEnds, dayEnd))
  return { ...base, searchesLeftToday: SEARCHES_PER_DAY - today.length }
}

/** Why the user can't search now, in words for the page. */
export function searchBlockedMessage(state: DailySearchState): string {
  if (state.searchBlockedBy === 'leads') return "You already have all of today's new leads. You can search again after 9 AM (IST)."
  if (state.searchBlockedBy === 'searches') return "You have used today's searches. You can search again after 9 AM (IST)."
  const clock = new Date(state.nextSearchAt ?? Date.now()).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  })
  return `You can search again at ${clock} (IST).`
}

/** Fails open: if Redis is down only the daily lead limit applies. */
export async function readDailySearch(redis: RedisService, userId: string, leadsLeft: number): Promise<DailySearchState> {
  try {
    const client = redis.getClient()
    const [manual, auto, searches] = await Promise.all([
      client.get(lastSearchKey(userId)),
      client.get(autoRunKey(userId)),
      client.get(searchTimesKey(userId)),
    ])
    return searchState({
      lastManual: manual ? String(manual) : null,
      auto: auto ? (JSON.parse(String(auto)) as AutoRun) : null,
      searches: searches ? (JSON.parse(String(searches)) as string[]) : [],
      leadsLeft,
    })
  } catch {
    return searchState({ searches: [], lastManual: null, auto: null, leadsLeft })
  }
}

/** Called only when a manual search succeeded. */
export async function recordDailySearch(redis: RedisService, userId: string, at = new Date()): Promise<string> {
  const iso = at.toISOString()
  try {
    const client = redis.getClient()
    const saved = await client.get(searchTimesKey(userId))
    const searches = [...(saved ? (JSON.parse(String(saved)) as string[]) : []), iso].slice(-SEARCHES_PER_DAY)
    await client.set(searchTimesKey(userId), JSON.stringify(searches), { EX: (2 * DAY_MS) / 1000 })
    await client.set(lastSearchKey(userId), iso)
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
    // Without the record the next run may search this user again; that is the safe side.
  }
}
