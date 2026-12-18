import { LeadPlatform } from '@prisma/client'
import { RedisService } from '../common/redis/redis.service'

// A "Get leads" search runs in the background, one platform group after
// another (LeadFinderService.searchInSteps). Its progress is kept in Redis, so
// the page can poll it, and the search finishes even if the page is closed.

export interface PlatformProgress {
  state: 'running' | 'completed' | 'failed' | 'skipped'
  /** Leads added by the platform's step (on the step's first platform) */
  leadsAdded: number
}

export interface SearchProgress {
  startedAt: number
  profileId: string
  platforms: Partial<Record<LeadPlatform, PlatformProgress>>
  finished: boolean
  /** Set when the search counted as one of today's searches */
  searchedAt: string | null
}

const progressKey = (userId: string) => `lf:search:${userId}`
const KEEP_SECONDS = 2 * 24 * 3_600

export async function saveProgress(redis: RedisService, userId: string, progress: SearchProgress): Promise<void> {
  await redis.getClient().set(progressKey(userId), JSON.stringify(progress), { EX: KEEP_SECONDS })
}

/** The user's latest search, running or finished. */
export async function readProgress(redis: RedisService, userId: string): Promise<SearchProgress | null> {
  const value = await redis.getClient().get(progressKey(userId))
  return value ? (JSON.parse(String(value)) as SearchProgress) : null
}

/** What the page polls: one id per platform of a search. */
export const searchJobId = (platform: LeadPlatform, startedAt: number) => `search-${platform}-${startedAt}`

export function parseSearchJobId(jobId: string): { platform: LeadPlatform; startedAt: number } | null {
  const m = /^search-([A-Z]+)-(\d{13})$/.exec(jobId)
  return m ? { platform: m[1] as LeadPlatform, startedAt: Number(m[2]) } : null
}
