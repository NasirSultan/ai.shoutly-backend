import { prisma } from '../lib/prisma'
import { SpamReason, spamReasonFor } from './spam'

/**
 * Recomputes `spamReason` for every stored copy of these dedupe keys. Called
 * after each fetch: a new copy can turn an older lead into possible spam.
 */
export async function refreshSpamGroups(dedupeKeys: string[]): Promise<number> {
  const keys = [...new Set(dedupeKeys)]
  if (!keys.length) return 0
  const rows = await prisma.socialRawPost.findMany({
    where: { dedupeKey: { in: keys } },
    select: { id: true, dedupeKey: true, title: true, body: true, aiSpam: true, spamReason: true },
  })
  const groups = new Map<string, typeof rows>()
  for (const r of rows) groups.set(r.dedupeKey, [...(groups.get(r.dedupeKey) ?? []), r])

  const byReason = new Map<SpamReason | null, string[]>()
  for (const group of groups.values()) {
    const reason = spamReasonFor(group)
    const changed = group.filter((r) => r.spamReason !== reason).map((r) => r.id)
    if (changed.length) byReason.set(reason, [...(byReason.get(reason) ?? []), ...changed])
  }
  let updated = 0
  for (const [spamReason, ids] of byReason) {
    updated += (await prisma.socialRawPost.updateMany({ where: { id: { in: ids } }, data: { spamReason } })).count
  }
  return updated
}

export interface CopyCount {
  /** How many times this author posted this text (1 = no copies) */
  posts: number
  /** In how many different subreddits or groups */
  places: number
}

/** Copies per dedupe key, for the "Posted 3 times in 2 groups" line. */
export async function copyCounts(dedupeKeys: string[]): Promise<Map<string, CopyCount>> {
  const keys = [...new Set(dedupeKeys)]
  const out = new Map<string, CopyCount>()
  if (!keys.length) return out
  const rows = await prisma.socialRawPost.findMany({
    where: { dedupeKey: { in: keys } },
    select: { dedupeKey: true, source: true },
  })
  const places = new Map<string, Set<string>>()
  for (const r of rows) {
    const c = out.get(r.dedupeKey) ?? { posts: 0, places: 0 }
    c.posts++
    out.set(r.dedupeKey, c)
    const set = places.get(r.dedupeKey) ?? new Set<string>()
    set.add((r.source ?? '').toLowerCase())
    places.set(r.dedupeKey, set)
  }
  for (const [key, c] of out) c.places = places.get(key)!.size
  return out
}
