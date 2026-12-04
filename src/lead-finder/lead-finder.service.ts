import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { FinderLeadStatus, LeadLocationMatch, LeadPlatform, Prisma, SearchProfile } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { readDailySearch, recordDailySearch, setPendingSearch, takePendingSearch } from './daily-search'
import { LeadFetchQueue } from './lead-fetch.queue'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { leadFinderConfig } from './lead-finder.types'
import { LeadFinderUser, assertLeadFinderAccess } from './lead-finder-access'
import { buildFetchJobId, buildQueryKey, normalizeTerms, queryKeyFromJobId } from './query-key'
import { ListLeadsDto } from './dto/list-leads.dto'
import { localSearchPlan, matchesForFilter, recomputeLocationMatches } from './location'
import { UpdateLeadDto } from './dto/update-lead.dto'

type AuthUser = LeadFinderUser

/** Longer than the slowest expected fetch (Apify run + AI), so the lock can't expire mid-fetch. */
const LOCK_TTL_SECONDS = 600

export interface PlatformFetchState {
  platform: LeadPlatform
  status: 'ready' | 'pending'
  jobId: string | null
  lastFetchedAt: string | null
}

@Injectable()
export class LeadFinderService {
  private readonly logger = new Logger(LeadFinderService.name)

  constructor(
    private readonly queue: LeadFetchQueue,
    private readonly limits: LeadFinderLimitsService,
    private readonly redis: RedisService,
  ) {}

  /**
   * POST /lead-finder/fetch: cache-first. For each platform on the profile:
   * fresh cache -> attach leads now (no Apify, no AI); otherwise take the lock
   * and enqueue a fetch, or, if someone else holds it, poll their job.
   */
  async requestLeads(user: AuthUser, profileId: string) {
    // Each fetch costs Apify runs and AI calls, so it is checked here, not only in the UI.
    await assertLeadFinderAccess(user)
    const profile = await this.getOwnedProfile(user.id, profileId)
    const isAdmin = user.role === 'SUPERADMIN'
    // An earlier search that finished after the page was closed still counts.
    await this.settlePendingSearch(user.id)
    const daily = await readDailySearch(this.redis, user.id, isAdmin)
    if (daily.searchesLeftToday === 0) {
      throw new HttpException(
        "You've already searched for leads today. Your leads are saved below; the next search is available tomorrow.",
        HttpStatus.TOO_MANY_REQUESTS,
      )
    }
    await this.limits.takeUserFetch(user.id)

    const { freshMinutes } = leadFinderConfig()
    const freshSince = new Date(Date.now() - freshMinutes * 60_000)
    const platforms: PlatformFetchState[] = []

    for (const platform of profile.platforms) {
      const queryKey = this.queryKeyFor(profile, platform)
      const pool = await prisma.leadPool.findUnique({ where: { queryKey } })
      const lastFetchedAt = pool?.fetchedAt.toISOString() ?? null

      if (pool && pool.fetchedAt > freshSince) {
        await this.attachPoolToUser(user.id, profile, queryKey)
        platforms.push({ platform, status: 'ready', jobId: null, lastFetchedAt })
        continue
      }

      const token = await this.limits.acquireFetchLock(queryKey, LOCK_TTL_SECONDS)
      if (token) {
        const jobId = buildFetchJobId(queryKey, freshMinutes)
        await this.limits.setLockedJob(queryKey, jobId, LOCK_TTL_SECONDS)
        try {
          await this.queue.add(
            {
              queryKey,
              platform,
              keywords: profile.keywords,
              subreddits: platform === 'REDDIT' ? profile.subreddits : [],
              topicKeywords: profile.topicKeywords,
              ...this.localJobData(profile, platform),
              industry: profile.industry,
              lockToken: token,
            },
            jobId,
          )
        } catch (err) {
          await this.limits.releaseFetchLock(queryKey, token)
          throw err
        }
        platforms.push({ platform, status: 'pending', jobId, lastFetchedAt })
      } else {
        // Another request is already fetching this exact query: wait on its job.
        const jobId = (await this.limits.getLockedJob(queryKey)) ?? buildFetchJobId(queryKey, freshMinutes)
        platforms.push({ platform, status: 'pending', jobId, lastFetchedAt })
      }
    }

    const ready = platforms.every((p) => p.status === 'ready')
    // Fresh cached results are a successful search too. A pending one counts
    // when its job completes (getFetchStatus); a failed one never counts.
    const searchedAt = ready ? await recordDailySearch(this.redis, user.id) : null
    if (!ready) {
      const jobIds = platforms.flatMap((p) => (p.status === 'pending' && p.jobId ? [p.jobId] : []))
      await setPendingSearch(this.redis, user.id, jobIds)
    }
    return {
      profileId: profile.id,
      status: ready ? 'ready' : 'pending',
      platforms,
      searchedAt,
    }
  }

  /** GET /lead-finder/fetch/:jobId?profileId=: poll a cache-miss fetch; attach leads when it finishes. */
  async getFetchStatus(user: AuthUser, jobId: string, profileId: string) {
    const profile = await this.getOwnedProfile(user.id, profileId)
    const queryKey = queryKeyFromJobId(jobId)
    const platform = profile.platforms.find((p) => this.queryKeyFor(profile, p) === queryKey)
    if (!platform) throw new NotFoundException('This fetch does not belong to the profile')

    const job = await this.queue.getJob(jobId)
    const state = job ? await job.getState() : 'missing'

    if (state === 'completed' || state === 'missing') {
      const pool = await prisma.leadPool.findUnique({ where: { queryKey } })
      if (pool) {
        const added = await this.attachPoolToUser(user.id, profile, queryKey)
        return {
          jobId,
          platform,
          state: 'completed' as const,
          result: job?.returnvalue ?? null,
          leadsAdded: added,
          lastFetchedAt: pool.fetchedAt.toISOString(),
          // The search succeeded: today's search is now used.
          searchedAt: await recordDailySearch(this.redis, user.id),
        }
      }
      if (state === 'missing') return { jobId, platform, state: 'failed' as const, error: 'Fetch not found' }
    }

    if (state === 'failed') {
      // Reddit/Facebook or the AI failed: show the most recent saved results,
      // marked "may be outdated" in the UI.
      if (await prisma.leadPool.findUnique({ where: { queryKey } })) {
        await this.attachPoolToUser(user.id, profile, queryKey)
      }
      return {
        jobId,
        platform,
        state: 'failed' as const,
        error: job?.failedReason ?? 'Fetch failed',
        outdated: true,
      }
    }

    return { jobId, platform, state: 'running' as const }
  }

  async listLeads(user: AuthUser, q: ListLeadsDto) {
    const page = q.page ?? 1
    const pageSize = q.pageSize ?? 30
    const { staleDays, minScore, minRelevance } = leadFinderConfig()
    const staleBefore = new Date(Date.now() - staleDays * 86_400_000)

    const locationMatches = matchesForFilter(q.location)
    const rawPost: Prisma.SocialRawPostWhereInput = {}
    if (q.platform) rawPost.platform = q.platform
    if (q.sentiment) rawPost.sentiment = q.sentiment

    const where: Prisma.FinderLeadWhereInput = {
      userId: user.id,
      ...(q.status ? { status: q.status } : {}),
      ...(q.profileId ? { profiles: { some: { profileId: q.profileId } } } : {}),
      ...(Object.keys(rawPost).length ? { rawPost } : {}),
      ...(locationMatches ? { locationMatch: { in: locationMatches } } : {}),
    }
    const newest: Prisma.FinderLeadOrderByWithRelationInput[] = [{ rawPost: { postedAt: 'desc' } }, { createdAt: 'desc' }]
    const orderBy: Prisma.FinderLeadOrderByWithRelationInput[] =
      q.sort === 'score'
        ? [{ score: 'desc' }, { createdAt: 'desc' }]
        : q.sort === 'nearest'
          ? [{ locationMatch: 'asc' }, ...newest] // enum is declared closest-first
          : newest

    const [leads, total, counts, byLocation] = await Promise.all([
      prisma.finderLead.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          rawPost: true,
          profiles: { include: { profile: { select: { id: true, name: true } } } },
        },
      }),
      prisma.finderLead.count({ where }),
      // Tab counts ignore the status filter, so every tab shows its own number.
      prisma.finderLead.groupBy({
        by: ['status'],
        where: { ...where, status: undefined },
        _count: { _all: true },
      }),
      // Location tab counts ignore the location filter, like the status tabs.
      prisma.finderLead.groupBy({
        by: ['locationMatch'],
        where: { ...where, locationMatch: undefined },
        _count: { _all: true },
      }),
    ])
    const locationCounts = { NEARBY: 0, STATE: 0, COUNTRY: 0, UNKNOWN: 0, OUTSIDE: 0 } as Record<LeadLocationMatch, number>
    byLocation.forEach((c) => (locationCounts[c.locationMatch] = c._count._all))

    const statusCounts = { NEW: 0, REPLIED: 0, DISMISSED: 0 } as Record<FinderLeadStatus, number>
    counts.forEach((c) => (statusCounts[c.status] = c._count._all))

    return {
      page,
      pageSize,
      total,
      statusCounts,
      locationCounts,
      leads: leads.map((l) => ({
        id: l.id,
        status: l.status,
        notALead: l.notALead,
        score: l.score,
        relevance: l.relevance,
        createdAt: l.createdAt,
        isStale: !l.rawPost.postedAt || l.rawPost.postedAt < staleBefore,
        // Added to reach the minimum lead count, below the normal thresholds
        lowerMatch: l.score < minScore || l.relevance < minRelevance,
        reply: l.reply,
        replyGeneratedAt: l.replyGeneratedAt,
        profiles: l.profiles.map((p) => p.profile),
        location: {
          match: l.locationMatch,
          city: l.rawPost.placeCity,
          state: l.rawPost.placeState,
          country: l.rawPost.placeCountry,
        },
        post: {
          platform: l.rawPost.platform,
          source: l.rawPost.source,
          title: l.rawPost.title,
          snippet: snippet(l.rawPost.body),
          // Full text for the "See more" view, capped so one long post can't bloat the page
          body: l.rawPost.body.slice(0, 5000),
          author: l.rawPost.author,
          authorAvatar: l.rawPost.authorAvatar,
          authorUrl: l.rawPost.authorUrl,
          imageUrl: l.rawPost.imageUrl,
          url: l.rawPost.url,
          postedAt: l.rawPost.postedAt,
          platformScore: l.rawPost.platformScore,
          commentCount: l.rawPost.commentCount,
          classification: l.rawPost.classification,
          intentScore: l.rawPost.intentScore,
          sentiment: l.rawPost.sentiment,
          sentimentReason: l.rawPost.sentimentReason,
          summary: l.rawPost.summary,
          need: l.rawPost.need,
        },
      })),
    }
  }

  async updateLead(user: AuthUser, id: string, dto: UpdateLeadDto) {
    const lead = await prisma.finderLead.findFirst({ where: { id, userId: user.id } })
    if (!lead) throw new NotFoundException('Lead not found')
    const data: Prisma.FinderLeadUpdateInput = {}
    if (dto.status) data.status = dto.status
    if (dto.notALead !== undefined) {
      data.notALead = dto.notALead
      if (dto.notALead) data.status = 'DISMISSED'
    }
    return prisma.finderLead.update({ where: { id }, data })
  }

  /**
   * Turns the cached posts of one query into this user's leads: genuine leads
   * above the score threshold, minus the profile's exclusion words. Existing
   * leads are never reset (status stays Replied/Dismissed), and cross-posts
   * collapse into one lead through the (userId, dedupeKey) unique key.
   */
  private async attachPoolToUser(userId: string, profile: SearchProfile, queryKey: string): Promise<number> {
    const { minScore, minRelevance, minLeads, fillMinRelevance } = leadFinderConfig()
    const select = {
      id: true,
      dedupeKey: true,
      intentScore: true,
      title: true,
      body: true,
      poolLinks: { where: { queryKey }, select: { relevance: true } },
    } satisfies Prisma.SocialRawPostSelect
    const exclusions = normalizeTerms(profile.exclusions)
    const notExcluded = (p: { title: string | null; body: string }) =>
      !matchesExclusion(`${p.title ?? ''}\n${p.body}`, exclusions)

    const posts = await prisma.socialRawPost.findMany({
      where: {
        poolLinks: { some: { queryKey, relevance: { gte: minRelevance } } },
        classification: 'GENUINE_LEAD',
        intentScore: { gte: minScore },
      },
      select,
    })
    let added = await this.createLeads(userId, profile.id, posts.filter(notExcluded))

    // Fewer than `minLeads` open leads: top up with the best genuine leads
    // that missed the score thresholds (shown as "lower match" in the list).
    const open = await prisma.finderLead.count({ where: { userId, status: { not: 'DISMISSED' } } })
    if (open < minLeads) {
      const owned = await prisma.finderLead.findMany({ where: { userId }, select: { dedupeKey: true } })
      const ownedKeys = new Set(owned.map((l) => l.dedupeKey))
      const candidates = await prisma.socialRawPost.findMany({
        where: {
          poolLinks: { some: { queryKey, relevance: { gte: fillMinRelevance } } },
          classification: 'GENUINE_LEAD',
        },
        select,
      })
      const fill = candidates
        .filter((p) => !ownedKeys.has(p.dedupeKey) && notExcluded(p))
        .sort(
          (a, b) =>
            (b.poolLinks[0]?.relevance ?? 0) - (a.poolLinks[0]?.relevance ?? 0) || b.intentScore - a.intentScore,
        )
      // Cross-posts share a dedupeKey: keep one per key so the count is right.
      const unique = [...new Map(fill.map((p) => [p.dedupeKey, p])).values()].slice(0, minLeads - open)
      added += await this.createLeads(userId, profile.id, unique)
    }
    // New leads start as UNKNOWN; place them against the business location.
    if (added > 0) await recomputeLocationMatches(userId, profile.placeNames)
    return added
  }

  private async createLeads(
    userId: string,
    profileId: string,
    kept: { id: string; dedupeKey: string; intentScore: number; poolLinks: { relevance: number }[] }[],
  ): Promise<number> {
    if (!kept.length) return 0

    const created = await prisma.finderLead.createMany({
      data: kept.map((p) => ({
        userId,
        rawPostId: p.id,
        dedupeKey: p.dedupeKey,
        score: p.intentScore,
        relevance: p.poolLinks[0]?.relevance ?? 0,
      })),
      skipDuplicates: true,
    })

    const leads = await prisma.finderLead.findMany({
      where: { userId, dedupeKey: { in: kept.map((p) => p.dedupeKey) } },
      select: { id: true },
    })
    await prisma.finderLeadProfile.createMany({
      data: leads.map((l) => ({ leadId: l.id, profileId })),
      skipDuplicates: true,
    })
    return created.count
  }

  /**
   * Counts a background search the user didn't wait for: if any of its jobs
   * completed, today's search is used (dated when it finished). Failed or
   * lost jobs don't count.
   */
  private async settlePendingSearch(userId: string) {
    const pending = await takePendingSearch(this.redis, userId)
    if (!pending) return
    for (const jobId of pending.jobIds) {
      const job = await this.queue.getJob(jobId)
      const state = job ? await job.getState() : 'missing'
      if (state === 'completed') {
        await recordDailySearch(this.redis, userId, new Date(job?.finishedOn ?? Date.now()))
        return
      }
      if (state === 'missing') {
        // Completed jobs are removed after an hour: a pool written since the
        // search started means it succeeded.
        const pool = await prisma.leadPool.findUnique({ where: { queryKey: queryKeyFromJobId(jobId) } })
        if (pool && pool.fetchedAt.getTime() >= new Date(pending.startedAt).getTime() - leadFinderConfig().freshMinutes * 60_000) {
          await recordDailySearch(this.redis, userId, pool.fetchedAt)
          return
        }
      }
      if (state !== 'failed' && state !== 'missing') {
        // Still running: keep waiting for it.
        await setPendingSearch(this.redis, userId, pending.jobIds)
        return
      }
    }
  }

  private async getOwnedProfile(userId: string, profileId: string) {
    const profile = await prisma.searchProfile.findFirst({ where: { id: profileId, userId } })
    if (!profile) throw new NotFoundException('Search profile not found')
    return profile
  }

  private queryKeyFor(profile: SearchProfile, platform: LeadPlatform) {
    return buildQueryKey(
      platform,
      profile.keywords,
      profile.subreddits,
      { keywords: profile.topicKeywords, industry: profile.industry },
      localSearchPlan(profile),
    )
  }

  /** The location-aware part of a fetch job, only for the platform it applies to. */
  private localJobData(profile: SearchProfile, platform: LeadPlatform) {
    const plan = localSearchPlan(profile)
    return platform === 'REDDIT'
      ? { localSubreddits: plan.subreddits }
      : { localFacebookQueries: plan.facebookQueries }
  }
}

/**
 * True when the text contains any exclusion as a whole word or phrase,
 * case-insensitive: "free" matches "a free app" but not "freelance".
 */
export function matchesExclusion(text: string, exclusions: string[]): boolean {
  if (!exclusions.length) return false
  const haystack = text.toLowerCase()
  return exclusions.some((phrase) => {
    const escaped = phrase.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(haystack)
  })
}

function snippet(body: string, max = 320) {
  const clean = body.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}…` : clean
}
