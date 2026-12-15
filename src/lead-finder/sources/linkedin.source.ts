import { Injectable, Logger } from '@nestjs/common'
import { ActorRunResult, ApifyService } from '../../lib/apify/apify.service'
import { FetchedPost } from '../lead-finder.types'

/**
 * LinkedIn post-search actors (no LinkedIn account needed), tried in order.
 * Both take every phrase in one run, charge per post and return the same post
 * id, so a post found by either is stored once.
 */
interface LinkedinActor {
  id: string
  input(queries: string[], perQuery: number): Record<string, unknown>
  normalize(item: Record<string, any>): FetchedPost | null
}

const MAX_HEADLINE = 120

function httpsOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('https://') ? value : null
}

/** Profile links carry a tracking part that can differ between searches; the link identifies the person. */
function profileUrl(value: unknown): string | null {
  return httpsOrNull(value)?.split(/[?#]/)[0] ?? null
}

/** The author's headline tells a recruiter or agency from a business owner. */
function headline(value: unknown): string | null {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text ? text.slice(0, MAX_HEADLINE) : null
}

export const LINKEDIN_ACTORS: LinkedinActor[] = [
  {
    // Returns at least 10 posts per phrase.
    id: 'datadoping/linkedin-posts-search-scraper',
    input: (queries, perQuery) => ({
      keywords: queries,
      max_posts: Math.max(perQuery, 10),
      sort_by: 'date_posted',
      date_filter: 'past-week',
    }),
    normalize: (item) => {
      const body = String(item.text ?? item.content?.text ?? '').trim()
      if (!item.activity_id || !body || !item.post_url) return null
      const postedAt = item.posted_at?.timestamp ?? item.timestamp
      return {
        platform: 'LINKEDIN',
        externalId: String(item.activity_id),
        source: headline(item.author?.headline),
        title: null,
        body,
        author: item.author?.name ?? item.owner_name ?? null,
        authorAvatar: httpsOrNull(item.author?.image_url ?? item.owner_profile_picture),
        authorUrl: profileUrl(item.author?.profile_url),
        imageUrl: httpsOrNull(item.image_url),
        url: item.post_url,
        postedAt: postedAt ? new Date(postedAt) : null, // ms
        platformScore: Number(item.stats?.total_reactions ?? item.total_reactions ?? 0),
        commentCount: Number(item.stats?.comments ?? item.comments ?? 0),
      }
    },
  },
  {
    id: 'harvestapi/linkedin-post-search',
    input: (queries, perQuery) => ({
      searchQueries: queries,
      maxPosts: perQuery,
      postedLimit: 'week',
      // By date it returned the last minutes' job ads, not posts matching the phrase.
      sortBy: 'relevance',
    }),
    normalize: (item) => {
      const body = String(item.content ?? '').trim()
      if (!item.id || !body || !item.linkedinUrl) return null
      return {
        platform: 'LINKEDIN',
        externalId: String(item.id),
        source: headline(item.author?.info),
        title: null,
        body,
        author: item.author?.name ?? null,
        authorAvatar: httpsOrNull(item.author?.avatar?.url),
        authorUrl: profileUrl(item.author?.linkedinUrl),
        imageUrl: httpsOrNull(item.postImages?.[0]?.url),
        url: item.linkedinUrl,
        postedAt: item.postedAt?.timestamp ? new Date(item.postedAt.timestamp) : null, // ms
        platformScore: Number(item.engagement?.likes ?? 0),
        commentCount: Number(item.engagement?.comments ?? 0),
      }
    },
  },
]

@Injectable()
export class LinkedinSource {
  private readonly logger = new Logger(LinkedinSource.name)

  constructor(private readonly apify: ApifyService) {}

  /**
   * Posts of the last week for every phrase, in one run. An actor that fails
   * or finds nothing hands over to the next; throws only when all of them failed.
   */
  async search(queries: string[], perQuery: number): Promise<FetchedPost[]> {
    if (this.apify.isMock) return this.normalizeAll(LINKEDIN_ACTORS[0], this.apify.readSample('linkedin-sample'))
    if (!queries.length) return []

    const failures: string[] = []
    for (const actor of LINKEDIN_ACTORS) {
      let run: ActorRunResult
      try {
        run = await this.apify.runActor(actor.id, actor.input(queries, perQuery), queries.length * Math.max(perQuery, 10))
      } catch (err) {
        failures.push(`${actor.id}: ${(err as Error).message}`)
        this.logger.warn(`${actor.id} failed, trying next actor: ${(err as Error).message}`)
        continue
      }
      const posts = this.normalizeAll(actor, run.items)
      if (posts.length) {
        if (actor === LINKEDIN_ACTORS[0]) this.apify.saveSample('linkedin-sample', run.items)
        return posts
      }
      // Items we can't read mean the actor changed its output, not that LinkedIn has no posts.
      if (run.items.length || run.status !== 'SUCCEEDED') failures.push(`${actor.id}: ${run.statusMessage}`)
      this.logger.warn(`${actor.id} returned no usable posts (${run.statusMessage}), trying next actor`)
    }
    if (failures.length === LINKEDIN_ACTORS.length) throw new Error(`All LinkedIn search actors failed. ${failures.join(' | ')}`)
    return []
  }

  private normalizeAll(actor: LinkedinActor, items: Record<string, any>[]): FetchedPost[] {
    return items.map((i) => actor.normalize(i)).filter((p): p is FetchedPost => p !== null)
  }
}
