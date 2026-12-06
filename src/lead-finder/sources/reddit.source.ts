import { Injectable } from '@nestjs/common'
import { ApifyService } from '../../lib/apify/apify.service'
import { FetchedPost } from '../lead-finder.types'

// Free actor that returns Reddit's own post JSON (no Reddit account or OAuth).
// Swap for Reddit's official API here if API access is approved later.
export const REDDIT_ACTOR = 'red_crawler/reddit-search'

// Reddit only returns posts containing every word, so a long phrase like
// "Looking for PMP Certificate Course" matches nothing and Reddit answers with
// unrelated posts. Intent words are the AI's job, not the search's.
const LEADING_INTENT = /^(i am |i'm |we are |we're )?(looking (for|to join|to hire|to buy)|want(ing)? to (join|buy|hire|learn)|need(ing)?( an?| the)?|hiring|hire|join|buy)\s+/i

/**
 * A client keyword as Reddit can search it: no brackets ("Search Engine
 * Optimization (SEO)" -> "Search Engine Optimization"), no "&", leading
 * intent words removed ("Looking to join PMP Certification" -> "PMP
 * Certification") unless that leaves one word ("need a developer" stays), at
 * most 4 words.
 */
export function toSearchTerm(keyword: string): string {
  const plain = keyword
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[()"]/g, ' ')
    .replace(/\s*&\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  let k = plain
  let prev = ''
  while (prev !== k) {
    prev = k
    k = k.replace(LEADING_INTENT, '').trim()
  }
  const words = (k.split(' ').filter(Boolean).length >= 2 ? k : plain).split(' ').filter(Boolean)
  return words.slice(0, 4).join(' ')
}

/** (need a developer) OR (hire app developer): Reddit search accepts OR and grouping. */
export function buildRedditSearchQuery(keywords: string[]): string {
  return [...new Set(keywords.map(toSearchTerm).filter(Boolean).map((k) => k.toLowerCase()))]
    .map((k) => (k.includes(' ') ? `(${k})` : k))
    .join(' OR ')
}

export function normalizeRedditItem(item: Record<string, any>): FetchedPost | null {
  // Skip pinned mod posts, NSFW, removed and locked posts (nobody can reply to those).
  if (item.stickied || item.over_18 || item.removed_by_category || item.locked) return null
  const id = item.name ?? (item.id ? `t3_${item.id}` : null)
  if (!id) return null
  const permalink: string = item.permalink ?? ''
  const url = permalink.startsWith('http')
    ? permalink
    : permalink
      ? `https://www.reddit.com${permalink}`
      : item.url ?? ''
  const author: string | null = item.author && item.author !== '[deleted]' ? item.author : null
  return {
    platform: 'REDDIT',
    externalId: id,
    source: item.subreddit ?? null,
    title: item.title ?? null,
    body: item.selftext ?? '',
    author,
    // Search results carry no avatar; the UI shows a Reddit-style default.
    authorAvatar: null,
    authorUrl: author ? `https://www.reddit.com/user/${encodeURIComponent(author)}` : null,
    imageUrl: redditImage(item),
    url,
    postedAt: item.created_utc ? new Date(item.created_utc * 1000) : null,
    platformScore: Number(item.score ?? 0),
    commentCount: Number(item.num_comments ?? 0),
  }
}

/** The post's own image: a direct i.redd.it link, else the thumbnail. */
function redditImage(item: Record<string, any>): string | null {
  const direct: string = item.url_overridden_by_dest ?? item.url ?? ''
  if (direct.startsWith('https://') && (/^https:\/\/i\.redd\.it\//.test(direct) || /\.(jpe?g|png|gif|webp)(\?|$)/i.test(direct))) {
    return direct
  }
  const thumb: string = item.thumbnail ?? ''
  return thumb.startsWith('https://') ? thumb.replace(/&amp;/g, '&') : null
}

export interface SubredditInfo {
  /** Lowercase name, no r/ */
  name: string
  subscribers: number
}

/** A subreddit search result, or null for NSFW/private ones nobody can post in. */
export function normalizeSubredditItem(item: Record<string, any>): SubredditInfo | null {
  const name = String(item.display_name ?? '').trim().toLowerCase()
  if (!name || item.over18 || !['public', 'restricted'].includes(item.subreddit_type)) return null
  return { name, subscribers: Number(item.subscribers ?? 0) }
}

@Injectable()
export class RedditSource {
  constructor(private readonly apify: ApifyService) {}

  /**
   * Subreddits matching a name, with their member counts (one small run).
   * Used to pick real, active local subreddits; [] in mock mode or on failure.
   */
  async findSubreddits(query: string, limit = 10): Promise<SubredditInfo[]> {
    if (this.apify.isMock) return []
    const run = await this.apify.runActor(
      REDDIT_ACTOR,
      { search_type: 'subreddits', search_query: query, search_limit: limit },
      limit,
    )
    return run.items.map(normalizeSubredditItem).filter((s): s is SubredditInfo => s !== null)
  }

  async search(keywords: string[], subreddits: string[], limit: number): Promise<FetchedPost[]> {
    let items: Record<string, any>[]
    if (this.apify.isMock) {
      items = this.apify.readSample('reddit-sample')
    } else {
      const input: Record<string, unknown> = {
        search_type: 'posts',
        search_query: buildRedditSearchQuery(keywords),
        search_sort: 'new',
        search_time_filter: 'month',
        search_limit: limit,
      }
      if (subreddits.length) input.search_subreddit = subreddits.join(',')
      const run = await this.apify.runActor(REDDIT_ACTOR, input, limit)
      items = run.items
      this.apify.saveSample('reddit-sample', items)
    }
    return items.map(normalizeRedditItem).filter((p): p is FetchedPost => p !== null)
  }
}
