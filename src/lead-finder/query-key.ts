import { createHash } from 'crypto'
import { LeadPlatform } from '@prisma/client'
import { stripContacts } from './spam'

/** Lowercase, trim, collapse spaces, drop a leading r/, de-duplicate and sort. */
export function normalizeTerms(terms: string[] | undefined | null): string[] {
  const cleaned = (terms ?? [])
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, ' ').replace(/^\/?r\//, ''))
    .filter(Boolean)
  return [...new Set(cleaned)].sort()
}

/**
 * The cache key is the query, not the user: posts are public, so two users
 * with the same keywords (and, on Reddit, the same subreddits) share one fetch.
 * No ':' in the key, because it also goes into BullMQ job ids.
 */
export function buildQueryKey(
  platform: LeadPlatform,
  keywords: string[],
  subreddits: string[],
  topicKeywords: string[] = [],
  local?: { subreddits: string[]; facebookQueries: string[] },
): string {
  const scope: Record<string, unknown> = {
    platform,
    keywords: normalizeTerms(keywords),
    subreddits: platform === 'REDDIT' ? normalizeTerms(subreddits) : [],
  }
  // Relevance is scored against the topic, so a different topic is a different
  // cache entry. Left out when there is none, so older keys stay the same.
  if (topicKeywords.length) scope.topic = normalizeTerms(topicKeywords)
  // A location-aware search fetches different posts, so it is its own cache
  // entry; users in the same place still share it. Left out when there is no
  // local search, so older keys stay the same.
  const localTerms = platform === 'REDDIT' ? normalizeTerms(local?.subreddits) : normalizeTerms(local?.facebookQueries)
  if (localTerms.length) scope.local = localTerms
  const hash = createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 32)
  return `${platform.toLowerCase()}_${hash}`
}

/** Deterministic job id: one fetch per query per freshness window. */
export function buildFetchJobId(queryKey: string, freshMinutes: number, now = Date.now()): string {
  const bucket = Math.floor(now / (freshMinutes * 60_000))
  return `${queryKey}-${bucket}`
}

/**
 * Job id for a search answered from saved posts: no queue job behind it, only
 * the time its results may be shown. Polled like a real fetch.
 */
export function buildCachedJobId(queryKey: string, readyAt: number): string {
  return `${queryKey}-c${readyAt}`
}

/** When a saved-posts search is ready (ms), or null for a real fetch job. */
export function cachedReadyAt(jobId: string): number | null {
  const m = /-c(\d{13})$/.exec(jobId)
  return m ? Number(m[1]) : null
}

export function queryKeyFromJobId(jobId: string): string {
  return jobId.split('-')[0]
}

/**
 * Same author posting the same request in several places becomes one lead.
 * Contact details are left out, so copies that differ only in the phone
 * number or link (a spam pattern, see spam.ts) are one lead too.
 * Without an author we can't tell, so the post is its own key.
 */
export function buildDedupeKey(
  platform: LeadPlatform,
  externalId: string,
  author: string | null,
  title: string | null,
  body: string,
): string {
  const who = author?.trim().toLowerCase()
  if (!who) return `${platform}|id|${externalId}`
  const what = stripContacts(title || body).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120)
  return `${platform}|${createHash('sha1').update(`${who}|${what}`).digest('hex')}`
}
