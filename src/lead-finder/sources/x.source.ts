import { Injectable } from '@nestjs/common'
import { ApifyService } from '../../lib/apify/apify.service'
import { FetchedPost } from '../lead-finder.types'

// Cheapest X search actor, no X account needed. Charges per post.
export const X_ACTOR = 'kaitoeasyapi/twitter-x-data-tweet-scraper-pay-per-result-cheapest'
// The actor returns at least this many posts per search, when there are that many.
const MIN_PER_SEARCH = 20
// Phrases joined into one search. Two groups rather than one, so a common
// phrase ("need a graphic designer") can't fill every place.
const PHRASES_PER_SEARCH = 4
// X cuts off searches of about 512 characters; the rest is for the place and filters.
const MAX_WORDING_CHARS = 420

const ASKING = /^(?:(?:i am |i'm |we are |we're )?looking for|(?:i |we )?need|(?:can|could) (?:anyone|someone) recommend|recommend)\s+/i

const clean = (text: string) => text.replace(/["“”()]/g, ' ').replace(/\s+/g, ' ').trim()

/** The usual ways of asking for the same thing: exact wording finds few posts on X. */
function wordings(phrase: string): string[] {
  const plain = clean(phrase)
  if (!plain) return []
  const wanted = plain.replace(ASKING, '')
  if (wanted === plain) return [`"${plain}"`]
  return [`looking for ${wanted}`, `need ${wanted}`, ...(/recommend/i.test(plain) ? [`recommend ${wanted}`] : [])].map((w) => `"${w}"`)
}

/**
 * The phrases as a few combined X searches: exact wording in quotes (without
 * quotes X returns mostly unrelated posts), posts of the last week, no replies.
 *   ("looking for a web developer" OR "need a web developer" OR ...) -filter:replies within_time:7d
 * Few searches on purpose: on Apify's free plan the actor runs only 5 per run,
 * and it stops the run after searches without posts. That is also why the
 * search with the place name, which often finds nothing, comes last.
 */
export function buildXQueries(phrases: string[], place?: string | null): string[] {
  const groups: string[][] = []
  let used = 0
  for (const phrase of phrases) {
    const words = wordings(phrase)
    if (!words.length) continue
    const length = words.join(' OR ').length + 4
    const group = groups[groups.length - 1]
    if (!group || used === PHRASES_PER_SEARCH || group.join(' OR ').length + length > MAX_WORDING_CHARS) {
      groups.push(words)
      used = 1
    } else {
      group.push(...words)
      used++
    }
  }
  const query = (words: string[], near?: string) =>
    [`(${[...new Set(words)].join(' OR ')})`, near ? `"${near}"` : '', '-filter:replies within_time:7d'].filter(Boolean).join(' ')
  const near = place ? clean(place) : ''
  return [...groups.map((g) => query(g)), ...(near && groups.length ? [query(groups[0], near)] : [])]
}

/**
 * Post text as a person sees it: "&amp;" decoded and t.co links replaced by
 * the real ones. Links to the post's own photo or video are removed: they
 * differ on every copy of a post and would look like a changed contact link
 * to the spam check.
 */
function postText(item: Record<string, any>): string {
  let text = String(item.text ?? '')
  for (const u of item.entities?.urls ?? []) {
    if (u?.url && u?.expanded_url) text = text.split(u.url).join(u.expanded_url)
  }
  return text
    .replace(/https:\/\/t\.co\/\w+/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[^\S\n]+/g, ' ')
    .trim()
}

export function normalizeXItem(item: Record<string, any>): FetchedPost | null {
  // Anything else in the dataset is a placeholder or notice from the actor.
  if (item.type !== 'tweet' || !item.id || !item.url) return null
  if (item.isRetweet || item.isReply || item.possiblySensitive) return null
  const body = postText(item)
  if (!body.replace(/https?:\/\/\S+/g, '').trim()) return null
  const handle: string | null = item.author?.userName || null
  const photo = (item.extendedEntities?.media ?? item.entities?.media ?? []).find((m: any) => m?.type === 'photo')
  const postedAt = item.createdAt ? new Date(item.createdAt) : null
  return {
    platform: 'X',
    externalId: String(item.id),
    // Free text from the author's profile ("Lagos, Nigeria"): a clue to where they are.
    source: String(item.author?.location ?? '').trim().slice(0, 80) || null,
    title: null,
    body,
    author: handle,
    authorAvatar: item.author?.profilePicture?.startsWith?.('https://') ? item.author.profilePicture : null,
    authorUrl: handle ? `https://x.com/${encodeURIComponent(handle)}` : null,
    imageUrl: photo?.media_url_https ?? null,
    url: item.url,
    postedAt: postedAt && !Number.isNaN(postedAt.getTime()) ? postedAt : null,
    platformScore: Number(item.likeCount ?? 0),
    commentCount: Number(item.replyCount ?? 0),
  }
}

@Injectable()
export class XSource {
  constructor(private readonly apify: ApifyService) {}

  /** Every phrase in one run; the first ones also with the place name, when there is one. */
  async search(phrases: string[], place: string | null, perSearch: number): Promise<FetchedPost[]> {
    let items: Record<string, any>[]
    if (this.apify.isMock) {
      items = this.apify.readSample('x-sample')
    } else {
      const searchTerms = buildXQueries(phrases, place)
      if (!searchTerms.length) return []
      const maxItems = Math.max(perSearch, MIN_PER_SEARCH)
      const run = await this.apify.runActor(X_ACTOR, { searchTerms, maxItems, queryType: 'Latest' }, searchTerms.length * maxItems)
      if (!run.items.length && run.status !== 'SUCCEEDED') throw new Error(`X search failed: ${run.statusMessage}`)
      items = run.items
      this.apify.saveSample('x-sample', items)
    }
    return items.map(normalizeXItem).filter((p): p is FetchedPost => p !== null)
  }
}
