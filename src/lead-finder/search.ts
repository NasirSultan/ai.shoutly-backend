import { Prisma } from '@prisma/client'

/** Longest search text allowed (also checked in the DTO). */
export const MAX_SEARCH_CHARS = 100
// More words than this are ignored, so one search can't build a huge query.
const MAX_SEARCH_WORDS = 10

/** The search as used: spaces tidied, null when empty. */
export function cleanSearch(search: string | undefined | null): string | null {
  const s = (search ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_CHARS)
  return s || null
}

/** Separate words, without repeats (case ignored). */
export function searchWords(search: string | null): string[] {
  if (!search) return []
  return [...new Set(search.toLowerCase().split(' ').filter(Boolean))].slice(0, MAX_SEARCH_WORDS)
}

/**
 * Lead filter for a search: every word must appear somewhere in the post
 * (title, text, author, AI summary, need, or where it was posted), in any
 * order, case ignored. null when there is nothing to search.
 */
export function searchWhere(search: string | null): Prisma.FinderLeadWhereInput | null {
  const words = searchWords(search)
  if (!words.length) return null
  return {
    AND: words.map((word) => {
      const has = { contains: word, mode: 'insensitive' as const }
      return {
        rawPost: {
          OR: [
            { title: has },
            { body: has },
            { author: has },
            { summary: has },
            { need: has },
            { source: has },
          ],
        },
      }
    }),
  }
}
