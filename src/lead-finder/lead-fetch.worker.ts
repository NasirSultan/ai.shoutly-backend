import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Job, Worker } from 'bullmq'
import { Prisma } from '@prisma/client'
import { RedisService } from '../common/redis/redis.service'
import { prisma } from '../lib/prisma'
import { LEAD_FETCH_QUEUE } from './lead-fetch.queue'
import { LeadClassifierService } from './lead-classifier.service'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { FetchedPost, LeadFetchJobData, LeadFetchJobResult, PostAnalysis, leadFinderConfig } from './lead-finder.types'
import { buildDedupeKey } from './query-key'
import { refreshSpamGroups } from './spam-groups'
import { FacebookSource } from './sources/facebook.source'
import { LinkedinSource } from './sources/linkedin.source'
import { RedditSource } from './sources/reddit.source'
import { XSource } from './sources/x.source'
import { cleanTextFields } from '../common/ai-text'

// The database is far away, so Prisma's default 5s limit is too short.
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 }

/**
 * Runs one fetch for one normalized query:
 * search the platform -> skip posts already stored -> classify only new ones
 * -> write posts, cache entry and links in one transaction -> release the lock.
 *
 * Runs inside the API process for the POC. In production it can run as a
 * separate process from the same codebase (only this worker, no HTTP server).
 */
@Injectable()
export class LeadFetchWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LeadFetchWorker.name)
  private worker!: Worker<LeadFetchJobData, LeadFetchJobResult>

  constructor(
    private readonly redisService: RedisService,
    private readonly reddit: RedditSource,
    private readonly facebook: FacebookSource,
    private readonly linkedin: LinkedinSource,
    private readonly x: XSource,
    private readonly classifier: LeadClassifierService,
    private readonly limits: LeadFinderLimitsService,
  ) {}

  onModuleInit() {
    this.worker = new Worker(LEAD_FETCH_QUEUE, (job) => this.process(job), {
      connection: this.redisService.createIORedisClient(),
      // One user's four platforms at the same time (Apify's free plan allows 5 runs at once).
      concurrency: 4,
    })
    this.worker.on('failed', (job, err) =>
      this.logger.error(`Fetch ${job?.id} failed (attempt ${job?.attemptsMade}): ${err.message}`),
    )
  }

  async onModuleDestroy() {
    await this.worker?.close()
  }

  async process(job: Job<LeadFetchJobData, LeadFetchJobResult>): Promise<LeadFetchJobResult> {
    const { queryKey, platform, keywords, subreddits, topicKeywords, lockToken } = job.data
    const local = { subreddits: job.data.localSubreddits ?? [], facebookQueries: job.data.localFacebookQueries ?? [], place: job.data.localPlace ?? null }
    try {
      // Half emoji in scraped text make the AI and the database refuse the whole batch.
      const fetched = dedupeById(await this.search(platform, keywords, subreddits, local)).map(cleanTextFields)
      const topic = topicKeywords?.length ? topicKeywords : keywords
      return await this.store(queryKey, platform, topic, fetched)
    } finally {
      await this.limits.releaseFetchLock(queryKey, lockToken)
    }
  }

  private async search(
    platform: LeadFetchJobData['platform'],
    keywords: string[],
    subreddits: string[],
    local: { subreddits: string[]; facebookQueries: string[]; place: string | null },
  ) {
    const cfg = leadFinderConfig()
    const mock = process.env.APIFY_MOCK === 'true'
    if (platform === 'REDDIT') {
      if (!mock) await this.limits.takeApifyCall('REDDIT', 'reddit-search')
      const posts = await this.reddit.search(keywords, subreddits, cfg.redditLimit)
      if (!local.subreddits.length) return posts
      // Location-aware: the same phrases again, only in the local subreddits
      // (r/kolkata, r/westbengal). One extra run.
      if (!mock) await this.limits.takeApifyCall('REDDIT', 'reddit-search-local')
      return [...(await this.reddit.search(keywords, local.subreddits, cfg.redditLocalLimit)), ...posts]
    }
    if (platform === 'X') {
      if (!mock) await this.limits.takeApifyCall('X', 'x-search')
      return this.x.search(keywords, local.place, cfg.xLimit)
    }
    // Location-aware: phrases with the place name go first, so the limited
    // Facebook runs (and LinkedIn posts) are spent on local posts.
    const queries = [...new Set([...local.facebookQueries, ...keywords])]
    if (platform === 'LINKEDIN') {
      if (!mock) await this.limits.takeApifyCall('LINKEDIN', 'linkedin-search')
      return this.linkedin.search(queries.slice(0, cfg.linkedinQueries), cfg.linkedinLimit)
    }
    if (!mock) {
      const runs = Math.min(queries.length, cfg.facebookQueries)
      for (let i = 0; i < runs; i++) await this.limits.takeApifyCall('FACEBOOK', 'facebook-search')
    }
    return this.facebook.search(queries, cfg.facebookLimit, cfg.facebookQueries)
  }

  private async store(
    queryKey: string,
    platform: LeadFetchJobData['platform'],
    topicKeywords: string[],
    fetched: FetchedPost[],
  ): Promise<LeadFetchJobResult> {
    const externalIds = fetched.map((p) => p.externalId)

    const existing = await prisma.socialRawPost.findMany({
      where: { platform, externalId: { in: externalIds } },
      select: {
        id: true,
        externalId: true,
        dedupeKey: true,
        poolLinks: { where: { queryKey }, select: { queryKey: true } },
      },
    })
    const known = new Set(existing.map((p) => p.externalId))
    const linkedToQuery = new Set(existing.filter((p) => p.poolLinks.length).map((p) => p.externalId))
    const fresh = fetched.filter((p) => !known.has(p.externalId))

    // Posts already analysed for this query (the "XYZ1" case) skip the AI entirely.
    // Posts stored by another query keep their classification but still need a
    // relevance score for this query's topic.
    const toAnalyse = fetched.filter((p) => !linkedToQuery.has(p.externalId))
    const analysed = toAnalyse.length ? await this.classifier.classify(toAnalyse, topicKeywords) : new Map<string, PostAnalysis>()
    const now = new Date()

    const rows: Prisma.SocialRawPostCreateManyInput[] = fresh
      .filter((p) => analysed.has(p.externalId))
      .map((p) => {
        const { relevance, ...c } = analysed.get(p.externalId)!
        return {
          ...p,
          dedupeKey: buildDedupeKey(p.platform, p.externalId, p.author, p.title, p.body),
          ...c,
          fetchedAt: now,
          lastSeenAt: now,
        }
      })

    // Posts the AI couldn't analyse are not stored or linked. If any were
    // skipped, let this cache entry go stale in 2 minutes so the next request retries them.
    const incomplete = analysed.size < toAnalyse.length
    const poolFetchedAt = incomplete
      ? new Date(now.getTime() - Math.max(leadFinderConfig().freshMinutes - 2, 0) * 60_000)
      : now

    await this.refreshPosterLinks(existing, fetched)

    await prisma.$transaction(async (tx) => {
      if (existing.length) {
        await tx.socialRawPost.updateMany({
          where: { id: { in: existing.map((p) => p.id) } },
          data: { lastSeenAt: now },
        })
        // Posts stored before location tagging get the place the AI just read,
        // without overwriting a place already stored.
        for (const post of existing) {
          const a = analysed.get(post.externalId)
          if (!a || (!a.placeCity && !a.placeState && !a.placeCountry)) continue
          await tx.socialRawPost.updateMany({
            where: { id: post.id, placeCity: null, placeState: null, placeCountry: null },
            data: { placeCity: a.placeCity, placeState: a.placeState, placeCountry: a.placeCountry },
          })
        }
      }
      // Posts saved before this check existed get its result now.
      for (const directRequest of [true, false]) {
        const ids = [...analysed].filter(([, a]) => a.directRequest === directRequest).map(([id]) => id)
        if (!existing.length || !ids.length) continue
        await tx.socialRawPost.updateMany({
          where: { id: { in: existing.map((p) => p.id) }, externalId: { in: ids }, directRequest: null },
          data: { directRequest },
        })
      }
      // The AI flags spam it sees now on posts stored earlier too (never unflags).
      const spamIds = [...analysed].filter(([, a]) => a.aiSpam).map(([id]) => id)
      if (existing.length && spamIds.length) {
        await tx.socialRawPost.updateMany({
          where: { id: { in: existing.map((p) => p.id) }, externalId: { in: spamIds }, aiSpam: false },
          data: { aiSpam: true },
        })
      }
      if (rows.length) await tx.socialRawPost.createMany({ data: rows, skipDuplicates: true })

      await tx.leadPool.upsert({
        where: { queryKey },
        create: { queryKey, platform, fetchedAt: poolFetchedAt },
        update: { fetchedAt: poolFetchedAt },
      })

      // Link newly analysed posts to this query with their relevance.
      const toLink = [...analysed.keys()]
      const stored = toLink.length
        ? await tx.socialRawPost.findMany({
            where: { platform, externalId: { in: toLink } },
            select: { id: true, externalId: true },
          })
        : []
      if (stored.length) {
        await tx.leadPoolPost.createMany({
          data: stored.map((p) => ({
            queryKey,
            rawPostId: p.id,
            relevance: analysed.get(p.externalId)!.relevance,
          })),
          skipDuplicates: true,
        })
      }
    }, TX_OPTIONS)

    // Before any lead is made from these posts: copies of the same text with a
    // different phone number (here or stored earlier) mark the group as spam.
    // Not fatal: without it the posts are only shown as normal leads.
    try {
      await refreshSpamGroups([...rows.map((r) => r.dedupeKey), ...existing.map((p) => p.dedupeKey)])
    } catch (err) {
      this.logger.error(`Spam check for ${queryKey} failed: ${(err as Error).message}`)
    }

    const result = {
      fetched: fetched.length,
      newPosts: fresh.length,
      classified: analysed.size,
      genuineLeads: rows.filter((r) => r.classification === 'GENUINE_LEAD').length,
      unclassified: toAnalyse.length - analysed.size,
    }
    this.logger.log(`Fetch ${queryKey}: ${JSON.stringify(result)}`)
    return result
  }

  /**
   * Platform photo links expire, so a re-fetch stores the latest ones. Only the
   * poster/image links change; the post content stays as first stored. One
   * query for all posts, outside the transaction; links are only cosmetic, so a
   * failure here never fails the fetch.
   */
  private async refreshPosterLinks(existing: { id: string; externalId: string }[], fetched: FetchedPost[]) {
    const byExternalId = new Map(fetched.map((p) => [p.externalId, p]))
    const values = existing.flatMap(({ id, externalId }) => {
      const p = byExternalId.get(externalId)
      if (!p || (!p.authorAvatar && !p.authorUrl && !p.imageUrl)) return []
      return [Prisma.sql`(${id}::text, ${p.authorAvatar || null}::text, ${p.authorUrl || null}::text, ${p.imageUrl || null}::text)`]
    })
    if (!values.length) return
    try {
      await prisma.$executeRaw`
        UPDATE "lead_finder_raw_posts" AS p
        SET "authorAvatar" = coalesce(v.avatar, p."authorAvatar"),
            "authorUrl" = coalesce(v.author_url, p."authorUrl"),
            "imageUrl" = coalesce(v.image, p."imageUrl")
        FROM (VALUES ${Prisma.join(values)}) AS v(id, avatar, author_url, image)
        WHERE p.id = v.id
      `
    } catch (err: any) {
      this.logger.warn(`Could not refresh poster links: ${err?.message ?? err}`)
    }
  }
}

function dedupeById(posts: FetchedPost[]): FetchedPost[] {
  const byId = new Map<string, FetchedPost>()
  for (const p of posts) byId.set(p.externalId, p)
  return [...byId.values()]
}
