import { LeadPlatform, Prisma } from '@prisma/client'

// Which posts become a user's leads, and which of their leads are shown.

export interface RankedPost {
  platform: LeadPlatform
  intentScore: number
  poolLinks: { relevance: number }[]
}

/** Best relevance first, then intent. */
export function byMatch(a: Omit<RankedPost, 'platform'>, b: Omit<RankedPost, 'platform'>): number {
  return (b.poolLinks[0]?.relevance ?? 0) - (a.poolLinks[0]?.relevance ?? 0) || b.intentScore - a.intentScore
}

/** Cross-posts share a dedupeKey: keeps the first per key so counts are right. */
export function uniqueByKey<T extends { dedupeKey: string }>(posts: T[]): T[] {
  const seen = new Set<string>()
  return posts.filter((p) => !seen.has(p.dedupeKey) && !!seen.add(p.dedupeKey))
}

interface Poster {
  platform: LeadPlatform
  author: string | null
  authorUrl: string | null
}

// Names many different people share, so they don't identify anyone.
const SHARED_NAME = /^(anonymous\b.*|\[deleted\]|facebook user|unknown)$/i

/** Who wrote a post, or null when that isn't known (anonymous, deleted). */
export function personKey(post: Poster): string | null {
  const name = post.author?.trim()
  if (!name || SHARED_NAME.test(name)) return null
  // Two people can have the same Facebook name, so the profile link wins.
  return `${post.platform}|${(post.authorUrl?.trim() || name).toLowerCase()}`
}

/** Keeps the first post per person; posts by unknown people all stay. */
export function uniqueByPerson<T extends Poster>(posts: T[]): T[] {
  const seen = new Set<string>()
  return posts.filter((p) => {
    const key = personKey(p)
    if (!key) return true
    return !seen.has(key) && !!seen.add(key)
  })
}

/**
 * Picks the new leads of a search. Each platform gets an equal share of `max`
 * (10 = 2 each for four platforms, rounded down so the last one to finish still
 * gets its share). When every platform is done (`allDone`), places left empty go
 * to the best remaining posts of any platform.
 *
 * `found` is best first per platform; `used` has the platform of each lead
 * the user already got today. The same input always gives the same pick,
 * so two polls finishing together can't add more than `max`.
 */
export function shareLeads<T extends RankedPost>(
  found: { platform: LeadPlatform; posts: T[] }[],
  used: LeadPlatform[],
  max: number,
  platformCount: number,
  allDone: boolean,
): T[] {
  const share = Math.floor(max / Math.max(platformCount, 1))
  let room = Math.max(max - used.length, 0)
  const picked: T[] = []
  const left: T[] = []
  for (const { platform, posts } of found) {
    const usedHere = used.filter((p) => p === platform).length
    const take = Math.min(Math.max(share - usedHere, 0), room)
    picked.push(...posts.slice(0, take))
    left.push(...posts.slice(take))
    room -= Math.min(posts.length, take)
  }
  if (allDone) picked.push(...left.sort(byMatch).slice(0, room))
  return picked
}

/**
 * The user's leads they may see. Open leads from posts that only ask for
 * advice (saved before those were left out) are hidden; leads the user
 * already handled, and posts our team picked, stay.
 */
export function visibleLeads(userId: string): Prisma.FinderLeadWhereInput {
  return {
    userId,
    OR: [
      { rawPost: { directRequest: true } },
      // Saved before this was checked
      { rawPost: { directRequest: null } },
      { status: { not: 'NEW' } },
      { rawPost: { teamPicks: { some: { userId } } } },
    ],
  }
}
