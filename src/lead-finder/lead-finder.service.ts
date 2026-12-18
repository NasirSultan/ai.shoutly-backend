import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { FinderLeadStatus, LeadLocationMatch, LeadPlatform, Prisma, SearchProfile } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { readPendingSearch, recordDailySearch, setPendingSearch, takePendingSearch, unlimitedSearches } from './daily-search'
import { LeadClassifierService } from './lead-classifier.service'
import { LeadFetchQueue } from './lead-fetch.queue'
import { currentDayStart } from './auto-search-schedule'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { leadFinderConfig } from './lead-finder.types'
import { LeadFinderUser, assertLeadFinderAccess } from './lead-finder-access'
import { buildCachedJobId, buildFetchJobId, buildQueryKey, cachedReadyAt, phrasesForRun, normalizeTerms, queryKeyFromJobId } from './query-key'
import { ListLeadsDto } from './dto/list-leads.dto'
import { localSearchPlan, matchesForFilter, readPlaceNames, recomputeLocationMatches } from './location'
import { copyCounts } from './spam-groups'
import { byMatch, personKey, shareLeads, uniqueByKey, uniqueByPerson, visibleLeads } from './lead-selection'
import { UpdateLeadDto } from './dto/update-lead.dto'
import { readSearchState } from './search-state'
import { LEADS_PAGE_SIZE, dropdownCounts, leadsPage, leadsPageSkip } from './pagination'
import { dateRanges, selectedDateFilter, selectedDateRange } from './date-filter'
import { cleanSearch, searchWhere } from './search'
import { DEMO_MAX_LEADS, DEMO_SEARCH_USED_MESSAGE, recordDemoSearch } from '../demo-accounts/demo'

type AuthUser = LeadFinderUser

/** Longer than the slowest expected fetch (Apify run + AI), so the lock can't expire mid-fetch. */
const LOCK_TTL_SECONDS = 600
// Possible spam leads added per search (hidden view, outside the daily limit)
const MAX_SPAM_LEADS_PER_SEARCH = 5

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
    private readonly classifier: LeadClassifierService,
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
    // An earlier search that finished after the page was closed still counts.
    const settled = await this.settlePendingSearch(user)
    const daily = await readSearchState(this.redis, user)
    if (daily.searchesLeftToday === 0) {
      // The page may have been closed before the search was shown: save its leads now.
      if (settled) await this.attachSavedPools(user, profile)
      if (user.isDemo) throw new HttpException(DEMO_SEARCH_USED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS)
      throw new HttpException(
        'Your leads update automatically at 9 AM and 9 PM (IST). New leads will appear here after the next update.',
        HttpStatus.TOO_MANY_REQUESTS,
      )
    }
    if (user.isDemo) await this.assertNoOtherDemoSearch(user.id, profile)
    await this.limits.takeUserFetch(user.id)

    const { freshMinutes } = leadFinderConfig()
    const freshSince = new Date(Date.now() - freshMinutes * 60_000)
    const platforms: PlatformFetchState[] = []

    for (const platform of profile.platforms) {
      const queryKey = this.queryKeyFor(profile, platform)
      const pool = await prisma.leadPool.findUnique({ where: { queryKey } })
      const lastFetchedAt = pool?.fetchedAt.toISOString() ?? null

      if (pool && pool.fetchedAt > freshSince) {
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
              keywords: this.searchTermsFor(profile, platform),
              subreddits: platform === 'REDDIT' ? profile.subreddits : [],
              topicKeywords: profile.topicKeywords,
              ...this.localJobData(profile, platform),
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

    // Everything is saved already: show it after a short wait, polled like a
    // real fetch. With a real fetch running too, saved leads are attached now.
    const { cachedWaitMinSeconds: minWait, cachedWaitMaxSeconds: maxWait } = leadFinderConfig()
    const allCached = platforms.length > 0 && platforms.every((p) => p.status === 'ready')
    const waitMs = Math.round((minWait + Math.random() * Math.max(maxWait - minWait, 0)) * 1000)
    if (allCached && waitMs > 0) {
      const readyAt = Date.now() + waitMs
      for (const p of platforms) {
        p.status = 'pending'
        p.jobId = buildCachedJobId(this.queryKeyFor(profile, p.platform), readyAt)
      }
    } else {
      const saved = platforms.filter((p) => p.status === 'ready').map((p) => p.platform)
      if (saved.length) await this.attachPools(user, profile, saved)
    }

    const ready = platforms.every((p) => p.status === 'ready')
    // Fresh cached results are a successful search too. A pending one counts
    // when its job completes (getFetchStatus); a failed one never counts.
    const searchedAt = ready ? await this.recordSearch(user) : null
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

    const readyAt = cachedReadyAt(jobId)
    if (readyAt !== null && Date.now() < readyAt) return { jobId, platform, state: 'running' as const }

    // A saved-posts search has no queue job: it continues as 'missing' and reads the pool.
    const job = readyAt === null ? await this.queue.getJob(jobId) : undefined
    const state = job ? await job.getState() : 'missing'

    if (state === 'completed' || state === 'missing') {
      const pool = await prisma.leadPool.findUnique({ where: { queryKey } })
      if (pool) {
        const stats = { heldBack: 0 }
        const added = await this.attachPools(user, profile, await this.settledPlatforms(user.id, profile, platform), {
          platform,
          stats,
        })
        return {
          jobId,
          platform,
          state: 'completed' as const,
          result: job?.returnvalue ?? null,
          leadsAdded: added,
          // Buyers found but held for a later run by the limit.
          leadsHeldBack: stats.heldBack,
          lastFetchedAt: pool.fetchedAt.toISOString(),
          // The search succeeded: today's search is now used.
          searchedAt: await this.recordSearch(user),
        }
      }
      if (state === 'missing') return { jobId, platform, state: 'failed' as const, error: 'Search failed. Please try again in a moment.' }
    }

    if (state === 'failed') {
      // The platform or the AI failed: show the most recent saved results,
      // marked "may be outdated" in the UI.
      // Its free places also go to the other platforms once they are done.
      await this.attachPools(user, profile, await this.settledPlatforms(user.id, profile, platform))
      return {
        jobId,
        platform,
        state: 'failed' as const,
        // The real reason is in the worker's log; users get a plain message.
        error: 'Search failed. Please try again in a moment.',
        outdated: true,
      }
    }

    return { jobId, platform, state: 'running' as const }
  }

  async listLeads(user: AuthUser, q: ListLeadsDto) {
    // Always 10 leads per request; a pageSize sent by the app is ignored.
    const skip = leadsPageSkip(q.page)
    const { staleDays, minScore, minRelevance } = leadFinderConfig()
    const staleBefore = new Date(Date.now() - staleDays * 86_400_000)

    const locationMatches = matchesForFilter(q.location)
    // Date filter: by the day the lead was found, IST. Bad dates are a 400 here.
    const ranges = dateRanges(Date.now(), q.from, q.to)
    const dateFilter = selectedDateFilter(q.date, q.from, q.to)
    const dateRange = selectedDateRange(dateFilter, ranges)

    const otherRawPost: Prisma.SocialRawPostWhereInput = {}
    if (q.sentiment) otherRawPost.sentiment = q.sentiment
    const rawPost: Prisma.SocialRawPostWhereInput = { ...otherRawPost, ...(q.platform ? { platform: q.platform } : {}) }

    // Possible spam is hidden unless asked for; every count below follows it.
    const spamFilter: Prisma.SocialRawPostWhereInput = { spamReason: q.spam === 'only' ? { not: null } : null }
    // Search: every word somewhere in the post. Every count below follows it.
    const search = cleanSearch(q.search)
    const searchFilter = searchWhere(search)
    // Every filter except platform and date: the base of the dropdown counts.
    const withoutPlatformAndDate: Prisma.FinderLeadWhereInput = {
      ...visibleLeads(user.id),
      ...(searchFilter ?? {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.profileId ? { profiles: { some: { profileId: q.profileId } } } : {}),
      rawPost: { ...otherRawPost, ...spamFilter },
      ...(locationMatches ? { locationMatch: { in: locationMatches } } : {}),
    }
    const where: Prisma.FinderLeadWhereInput = {
      ...withoutPlatformAndDate,
      rawPost: { ...rawPost, ...spamFilter },
      ...(dateRange ? { createdAt: dateRange } : {}),
    }
    const newest: Prisma.FinderLeadOrderByWithRelationInput[] = [{ rawPost: { postedAt: 'desc' } }, { createdAt: 'desc' }]
    // `id` last: leads created together share createdAt, and without a unique
    // tie-breaker one lead could show on two pages and another on none.
    const orderBy: Prisma.FinderLeadOrderByWithRelationInput[] = [
      ...(q.sort === 'score'
        ? [{ score: 'desc' as const }, { createdAt: 'desc' as const }]
        : q.sort === 'nearest'
          ? [{ locationMatch: 'asc' as const }, ...newest] // enum is declared closest-first
          : newest),
      { id: 'asc' },
    ]

    const [leads, total, counts, byLocation, spamCount, facets] = await Promise.all([
      prisma.finderLead.findMany({
        where,
        orderBy,
        skip,
        take: LEADS_PAGE_SIZE,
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
      // For the "N hidden as possible spam" link: same filters, spam only.
      prisma.finderLead.count({ where: { ...where, rawPost: { ...rawPost, spamReason: { not: null } } } }),
      // Platform and date dropdown counts: one small query (found date and
      // platform only), counted below. A user has at most a few hundred leads.
      prisma.finderLead.findMany({
        where: withoutPlatformAndDate,
        select: { createdAt: true, rawPost: { select: { platform: true } } },
      }),
    ])
    const { platformCounts, dateCounts } = dropdownCounts(
      facets.map((f) => ({ createdAt: f.createdAt, platform: f.rawPost.platform })),
      q.platform,
      dateRange,
      ranges,
    )
    const copies = await copyCounts(leads.map((l) => l.rawPost.dedupeKey))
    const locationCounts = { NEARBY: 0, STATE: 0, COUNTRY: 0, UNKNOWN: 0, OUTSIDE: 0 } as Record<LeadLocationMatch, number>
    byLocation.forEach((c) => (locationCounts[c.locationMatch] = c._count._all))

    const picks = await prisma.leadTeamPick.findMany({
      where: { userId: user.id, rawPostId: { in: leads.map((l) => l.rawPostId) } },
      select: { rawPostId: true },
    })
    const pickIds = new Set(picks.map((p) => p.rawPostId))
    // A pick the AI accepted by itself is a normal lead.
    const isTeamPick = (l: (typeof leads)[number]) =>
      pickIds.has(l.rawPostId) && l.rawPost.classification !== 'GENUINE_LEAD'

    const statusCounts = { NEW: 0, REPLIED: 0, DISMISSED: 0 } as Record<FinderLeadStatus, number>
    counts.forEach((c) => (statusCounts[c.status] = c._count._all))

    return {
      // page, pageSize (always 10), total, totalPages, hasNextPage, hasPrevPage
      ...leadsPage(q.page, total),
      statusCounts,
      locationCounts,
      spamCount,
      // Each ignores its own filter and follows all the others.
      platformCounts,
      dateCounts,
      // The date option applied (from/to without `date` mean custom)
      date: dateFilter,
      // The search text used (spaces tidied), null when none
      search,
      leads: leads.map((l) => ({
        id: l.id,
        status: l.status,
        notALead: l.notALead,
        // Chosen by our team, not by the AI: shown with a label instead of scores
        teamPicked: isTeamPick(l),
        score: isTeamPick(l) ? null : l.score,
        relevance: isTeamPick(l) ? null : l.relevance,
        createdAt: l.createdAt,
        isStale: !l.rawPost.postedAt || l.rawPost.postedAt < staleBefore,
        // Added to reach the minimum lead count, below the normal thresholds
        lowerMatch: !isTeamPick(l) && (l.score < minScore || l.relevance < minRelevance),
        reply: l.reply,
        replyGeneratedAt: l.replyGeneratedAt,
        // Possible spam: why (REPOSTED_DIFFERENT_CONTACTS / AI_FLAGGED), null when not
        spam: l.rawPost.spamReason ? { reason: l.rawPost.spamReason } : null,
        // Same text posted more than once by this author (merged into this lead)
        copies: copies.get(l.rawPost.dedupeKey) ?? { posts: 1, places: 1 },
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

  /** Marks the user's search as used. Only called when it succeeded. */
  private async recordSearch(user: AuthUser, at = new Date()): Promise<string> {
    if (user.isDemo) await recordDemoSearch(user.id, at)
    return recordDailySearch(this.redis, user.id, at)
  }

  /** A demo's one search can't be started for several profiles at the same time. */
  private async assertNoOtherDemoSearch(userId: string, profile: SearchProfile) {
    const pending = await readPendingSearch(this.redis, userId)
    if (!pending) return
    const own = new Set(profile.platforms.map((p) => this.queryKeyFor(profile, p)))
    if (pending.jobIds.some((id) => !own.has(queryKeyFromJobId(id)))) {
      throw new HttpException('Your lead search is still running. Please wait for it to finish.', HttpStatus.TOO_MANY_REQUESTS)
    }
  }

  /**
   * For the admin's demo list: if a demo user closed the page during their
   * search and all of it is over now, counts it and saves its leads.
   * Returns 'running' while a search is still going.
   */
  async settleDemoSearch(user: AuthUser): Promise<'running' | 'idle'> {
    const pending = await readPendingSearch(this.redis, user.id)
    if (!pending) return 'idle'
    for (const jobId of pending.jobIds) {
      const readyAt = cachedReadyAt(jobId)
      const running = readyAt !== null ? Date.now() < readyAt : (await this.fetchState(jobId)) === 'running'
      if (running) return 'running'
    }
    if (!(await this.settlePendingSearch(user))) return 'idle'
    const searched = new Set(pending.jobIds.map(queryKeyFromJobId))
    const profiles = await prisma.searchProfile.findMany({ where: { userId: user.id } })
    const profile = profiles.find((p) => p.platforms.some((platform) => searched.has(this.queryKeyFor(p, platform))))
    if (profile) await this.attachSavedPools(user, profile)
    return 'idle'
  }

  /** Two polls finishing together could each add leads: keeps a demo's first ones. Returns how many were removed. */
  private async trimDemoLeads(userId: string): Promise<number> {
    const extra = await prisma.finderLead.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: DEMO_MAX_LEADS,
      select: { id: true },
    })
    if (!extra.length) return 0
    const { count } = await prisma.finderLead.deleteMany({ where: { id: { in: extra.map((l) => l.id) } } })
    return count
  }

  /**
   * The profile's platforms whose search is over: the given one, plus the
   * others unless their part of the user's current search is still running.
   */
  private async settledPlatforms(userId: string, profile: SearchProfile, done: LeadPlatform): Promise<LeadPlatform[]> {
    const pending = await readPendingSearch(this.redis, userId)
    const settled: LeadPlatform[] = []
    for (const platform of profile.platforms) {
      if (platform !== done) {
        const queryKey = this.queryKeyFor(profile, platform)
        const jobId = pending?.jobIds.find((id) => queryKeyFromJobId(id) === queryKey)
        if (jobId) {
          const readyAt = cachedReadyAt(jobId)
          const running = readyAt !== null ? Date.now() < readyAt : (await this.fetchState(jobId)) === 'running'
          if (running) continue
        }
      }
      settled.push(platform)
    }
    return settled
  }

  /**
   * Turns the saved posts of the given platforms into this user's leads: only
   * people directly asking to buy or hire (never advice posts), one lead per
   * person, minus the profile's exclusion words. Existing leads are never
   * reset (status stays Replied/Dismissed).
   *
   * Up to `maxNewLeads` a day (9 AM to 9 AM IST, both runs), shared equally
   * between the platforms so one can't use up the others' places. Places a
   * platform can't fill go to the others, once `platforms` has all of them.
   * Places still free then go to matching buyers other searches found.
   *
   * `report.stats.heldBack`: buyers of `report.platform` not added because the
   * limit was reached (they come in a later run).
   * `topUp` false: no weaker leads yet, more platforms are still to be searched.
   */
  private async attachPools(
    user: AuthUser,
    profile: SearchProfile,
    platforms: LeadPlatform[],
    report?: { platform: LeadPlatform; stats: { heldBack: number } },
    topUp = true,
  ): Promise<number> {
    const userId = user.id
    const { minScore, minRelevance, minLeads, fillMinRelevance } = leadFinderConfig()
    const allDone = profile.platforms.every((p) => platforms.includes(p))
    const { max, since } = this.leadLimit(user)

    const alreadyNew = await this.newSince(userId, since)
    let added = await this.attachTeamPicks(userId, profile, Math.max(max - alreadyNew.length, 0))
    const used = added ? await this.newSince(userId, since) : alreadyNew

    const exclusions = normalizeTerms(profile.exclusions)
    const notExcluded = (p: { title: string | null; body: string }) =>
      !matchesExclusion(`${p.title ?? ''}\n${p.body}`, exclusions)
    const searches = platforms.map((platform) => {
      const queryKey = this.queryKeyFor(profile, platform)
      return {
        platform,
        queryKey,
        select: rankedPostSelect(queryKey),
        leadPosts: {
          poolLinks: { some: { queryKey, relevance: { gte: minRelevance } } },
          directRequest: true,
          // Strict: a direct request counts even without buying details.
          ...(profile.strict
            ? { classification: { not: 'TANGENTIAL_MENTION' as const } }
            : { classification: 'GENUINE_LEAD' as const, intentScore: { gte: minScore } }),
        } satisfies Prisma.SocialRawPostWhereInput,
      }
    })

    const owned = await this.ownedLeads(userId)
    const known: SelectedPost[] = []
    const fresh: { platform: LeadPlatform; posts: SelectedPost[] }[] = []
    for (const { platform, select, leadPosts } of searches) {
      const posts = await prisma.socialRawPost.findMany({ where: { ...leadPosts, spamReason: null }, select })
      const kept = posts.filter(notExcluded)
      // Posts the user already has take no room, they only get linked to this profile.
      known.push(...kept.filter((p) => owned.keys.has(p.dedupeKey)))
      fresh.push({ platform, posts: newPeople(kept, owned) })
    }
    const best = await this.pickChecked(profile, (rejected) =>
      shareLeads(
        fresh.map((f) => ({ ...f, posts: f.posts.filter((p) => !rejected.has(p.id)) })),
        used,
        max,
        profile.platforms.length,
        allDone,
      ),
    )
    if (report) {
      const chosen = new Set(best.map((p) => p.id))
      const own = fresh.find((f) => f.platform === report.platform)
      report.stats.heldBack = (own?.posts ?? []).filter((p) => !chosen.has(p.id)).length
    }
    added += await this.createLeads(userId, profile.id, [...known, ...best])

    const savedRoom = max - alreadyNew.length - added
    if (allDone && savedRoom > 0) {
      const ownedNow = await this.ownedLeads(userId)
      const matches: SelectedPost[] = []
      for (const { platform, queryKey, select, leadPosts } of searches) {
        if (!(await this.linkSavedBuyers(profile, platform, queryKey, ownedNow, notExcluded))) continue
        const posts = await prisma.socialRawPost.findMany({ where: { ...leadPosts, spamReason: null }, select })
        matches.push(...posts.filter(notExcluded))
      }
      const ranked = newPeople(matches, ownedNow)
      const picked = await this.pickChecked(profile, (rejected) =>
        ranked.filter((p) => !rejected.has(p.id)).slice(0, savedRoom),
      )
      added += await this.createLeads(userId, profile.id, picked)
    }

    // Fewer than `minLeads` open leads: top up with the best buyers that
    // missed the score thresholds (shown as "lower match" in the list).
    const room = max - alreadyNew.length - added
    if (topUp && !profile.strict && allDone && room > 0) {
      const open = await prisma.finderLead.count({ where: { AND: [visibleLeads(userId), { status: { not: 'DISMISSED' } }] } })
      if (open < minLeads) {
        const ownedNow = await this.ownedLeads(userId)
        const candidates: SelectedPost[] = []
        for (const { queryKey, select } of searches) {
          const posts = await prisma.socialRawPost.findMany({
            where: {
              poolLinks: { some: { queryKey, relevance: { gte: fillMinRelevance } } },
              classification: 'GENUINE_LEAD',
              directRequest: true,
              spamReason: null,
            },
            select,
          })
          candidates.push(...posts.filter(notExcluded))
        }
        const ranked = newPeople(candidates, ownedNow)
        const fill = await this.pickChecked(profile, (rejected) =>
          ranked.filter((p) => !rejected.has(p.id)).slice(0, Math.min(minLeads - open, room)),
        )
        added += await this.createLeads(userId, profile.id, fill)
      }
    }

    // Possible spam that would otherwise be a lead goes to the hidden
    // "possible spam" view, outside the daily limit and the "N new" count.
    let spamAdded = 0
    for (const { select, leadPosts } of user.isDemo ? [] : searches) {
      spamAdded += await this.attachPossibleSpam(userId, profile.id, leadPosts, select, notExcluded)
    }

    if (user.isDemo) added = Math.max(added - (await this.trimDemoLeads(userId)), 0)

    // New leads start as UNKNOWN; place them against the business location
    // (no location set: UNKNOWN is already right).
    if (added + spamAdded > 0 && readPlaceNames(profile.placeNames)) {
      await recomputeLocationMatches(userId, profile.placeNames)
    }
    return added
  }

  /**
   * Buyers already saved by other searches (other users, older keywords) that
   * this search didn't find: the AI scores how well each fits this profile, and
   * the score is kept on this search's pool, so a post is scored once per search.
   * Recent posts only. Returns how many posts were scored; no Apify call.
   */
  private async linkSavedBuyers(
    profile: SearchProfile,
    platform: LeadPlatform,
    queryKey: string,
    owned: OwnedLeads,
    notExcluded: (p: { title: string | null; body: string }) => boolean,
  ): Promise<number> {
    const topic = profile.topicKeywords.length ? profile.topicKeywords : profile.keywords
    // No pool yet (its first search failed): nothing to keep the scores on.
    if (!topic.length || !(await prisma.leadPool.findUnique({ where: { queryKey }, select: { queryKey: true } }))) return 0

    const { minScore, staleDays, savedLeadsChecked } = leadFinderConfig()
    const posts = await prisma.socialRawPost.findMany({
      where: {
        platform,
        classification: 'GENUINE_LEAD',
        directRequest: true,
        intentScore: { gte: minScore },
        spamReason: null,
        postedAt: { gte: new Date(Date.now() - staleDays * 24 * 60 * 60_000) },
        poolLinks: { none: { queryKey } },
      },
      select: { ...rankedPostSelect(queryKey), source: true },
      orderBy: { postedAt: 'desc' },
      take: savedLeadsChecked,
    })
    const candidates = posts.filter(
      (p) => notExcluded(p) && !owned.keys.has(p.dedupeKey) && !owned.people.has(personKey(p) ?? ''),
    )
    if (!candidates.length) return 0

    const scores = await this.classifier.scoreRelevance(candidates, topic)
    if (!scores.size) return 0
    await prisma.leadPoolPost.createMany({
      data: [...scores].map(([rawPostId, relevance]) => ({ queryKey, rawPostId, relevance })),
      skipDuplicates: true,
    })
    return scores.size
  }

  /**
   * The final check before leads are given: `pick` chooses leads without the
   * posts rejected so far; the AI looks at that choice once more, and posts it
   * clearly rejects make room for the next best ones. "Unsure" is kept. Each
   * verdict is saved per profile, so a post is checked once per business.
   */
  private async pickChecked<T extends SelectedPost>(
    profile: SearchProfile,
    pick: (rejected: Set<string>) => T[],
  ): Promise<T[]> {
    const rejected = new Set<string>()
    const passed = new Set<string>()
    for (let round = 0; round < FINAL_CHECK_ROUNDS; round++) {
      const picked = pick(rejected)
      const toCheck = picked.filter((p) => !passed.has(p.id))
      const rejectedNow = await this.finalCheckRejects(profile, toCheck)
      toCheck.forEach((p) => !rejectedNow.includes(p.id) && passed.add(p.id))
      if (!rejectedNow.length) return picked
      rejectedNow.forEach((id) => rejected.add(id))
    }
    return pick(rejected)
  }

  /** Ids of posts the final check clearly rejects for this profile. Fails open (nothing rejected). */
  private async finalCheckRejects(profile: SearchProfile, posts: SelectedPost[]): Promise<string[]> {
    if (!posts.length) return []
    const key = (postId: string) => `lf:final:${profile.id}:${postId}`
    const verdicts = new Map<string, string>()
    try {
      const client = this.redis.getClient()
      const saved = await Promise.all(posts.map((p) => client.get(key(p.id))))
      saved.forEach((v, i) => v && verdicts.set(posts[i].id, String(v)))
    } catch {
      // Cache down: ask again.
    }
    const unchecked = posts.filter((p) => !verdicts.has(p.id))
    if (unchecked.length) {
      const topic = profile.topicKeywords.length ? profile.topicKeywords : profile.keywords
      const fresh = await this.classifier.finalCheck(unchecked, topic)
      for (const [postId, verdict] of fresh) {
        verdicts.set(postId, verdict)
        try {
          await this.redis.getClient().set(key(postId), verdict, { EX: FINAL_CHECK_CACHE_SECONDS })
        } catch {
          // Not saved: checked again next time.
        }
      }
    }
    return posts.filter((p) => verdicts.get(p.id) === 'no').map((p) => p.id)
  }

  /** The most new leads the user may get, and since when they are counted. */
  private leadLimit(user: AuthUser): { max: number; since: Date } {
    // A demo's limit is for its whole life, not per day.
    if (user.isDemo) return { max: DEMO_MAX_LEADS, since: new Date(0) }
    // Local testing (LEAD_FINDER_UNLIMITED_SEARCHES) lifts the cap too.
    const unlimited = user.role === 'SUPERADMIN' || unlimitedSearches()
    return { max: unlimited ? Infinity : leadFinderConfig().maxNewLeads, since: currentDayStart() }
  }

  /** New leads the user can still get today (admins: no limit). */
  async leadsLeftToday(user: AuthUser): Promise<number> {
    const { max, since } = this.leadLimit(user)
    return max === Infinity ? max : Math.max(max - (await this.newSince(user.id, since)).length, 0)
  }

  /**
   * Platform of each lead the user got since `since` (normally 9 AM IST).
   * Manual and automatic searches both count; possible spam
   * and hidden leads don't use up the user's places.
   */
  private async newSince(userId: string, since: Date): Promise<LeadPlatform[]> {
    const leads = await prisma.finderLead.findMany({
      where: { AND: [visibleLeads(userId), { createdAt: { gte: since }, rawPost: { spamReason: null } }] },
      select: { rawPost: { select: { platform: true } } },
    })
    return leads.map((l) => l.rawPost.platform)
  }

  private async attachPossibleSpam(
    userId: string,
    profileId: string,
    leadPosts: Prisma.SocialRawPostWhereInput,
    select: ReturnType<typeof rankedPostSelect>,
    notExcluded: (p: { title: string | null; body: string }) => boolean,
  ): Promise<number> {
    const spam = await prisma.socialRawPost.findMany({ where: { ...leadPosts, spamReason: { not: null } }, select })
    if (!spam.length) return 0
    const owned = await this.ownedLeads(userId)
    const fresh = uniqueByKey(spam.filter((p) => !owned.keys.has(p.dedupeKey) && notExcluded(p)).sort(byMatch))
    return this.createLeads(userId, profileId, fresh.slice(0, MAX_SPAM_LEADS_PER_SEARCH))
  }

  /** What the user already has, hidden and dismissed leads included: post keys and the people who wrote them. */
  private async ownedLeads(userId: string): Promise<OwnedLeads> {
    const leads = await prisma.finderLead.findMany({
      where: { userId },
      select: { dedupeKey: true, rawPost: { select: { platform: true, author: true, authorUrl: true } } },
    })
    return {
      keys: new Set(leads.map((l) => l.dedupeKey)),
      people: new Set(leads.flatMap((l) => personKey(l.rawPost) ?? [])),
    }
  }

  /** Posts our team picked for this user, when the search is about the same topic. */
  private async attachTeamPicks(userId: string, profile: SearchProfile, room: number): Promise<number> {
    const picks = await prisma.leadTeamPick.findMany({
      where: { userId },
      select: {
        topics: true,
        rawPost: {
          select: { id: true, dedupeKey: true, intentScore: true, poolLinks: { select: { relevance: true }, take: 1 } },
        },
      },
      orderBy: { createdAt: 'asc' },
    })
    if (!picks.length) return 0
    const owned = await this.ownedLeads(userId)
    const posts = picks
      .filter((p) => matchesTopic(p.topics, [...profile.topicKeywords, ...profile.keywords]))
      .map((p) => p.rawPost)
      .filter((p) => !owned.keys.has(p.dedupeKey))
    return this.createLeads(userId, profile.id, uniqueByKey(posts).slice(0, room))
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
  private async settlePendingSearch(user: AuthUser): Promise<boolean> {
    const userId = user.id
    const pending = await takePendingSearch(this.redis, userId)
    if (!pending) return false
    for (const jobId of pending.jobIds) {
      const readyAt = cachedReadyAt(jobId)
      if (readyAt !== null) {
        if (Date.now() < readyAt) {
          await setPendingSearch(this.redis, userId, pending.jobIds)
          return false
        }
        await this.recordSearch(user, new Date(readyAt))
        return true
      }
      const job = await this.queue.getJob(jobId)
      const state = job ? await job.getState() : 'missing'
      if (state === 'completed') {
        await this.recordSearch(user, new Date(job?.finishedOn ?? Date.now()))
        return true
      }
      if (state === 'missing') {
        // Completed jobs are removed after an hour: a pool written since the
        // search started means it succeeded.
        const pool = await prisma.leadPool.findUnique({ where: { queryKey: queryKeyFromJobId(jobId) } })
        if (pool && pool.fetchedAt.getTime() >= new Date(pending.startedAt).getTime() - leadFinderConfig().freshMinutes * 60_000) {
          await this.recordSearch(user, pool.fetchedAt)
          return true
        }
      }
      if (state !== 'failed' && state !== 'missing') {
        // Still running: keep waiting for it.
        await setPendingSearch(this.redis, userId, pending.jobIds)
        return false
      }
    }
    return false
  }

  /**
   * Scheduled search (9 AM / 9 PM IST): starts a fresh fetch for each of the
   * given platforms, unless one ran in the last `skipIfFetchedWithinMinutes`
   * (e.g. the user just searched). Returns the jobs to wait for. Doesn't use
   * the user's one manual search a day.
   */
  async startScheduledFetch(
    profile: SearchProfile,
    skipIfFetchedWithinMinutes: number,
    platforms: LeadPlatform[] = profile.platforms,
  ): Promise<string[]> {
    const { freshMinutes } = leadFinderConfig()
    const recentSince = new Date(Date.now() - skipIfFetchedWithinMinutes * 60_000)
    const jobIds: string[] = []
    for (const platform of platforms) {
      const queryKey = this.queryKeyFor(profile, platform)
      const pool = await prisma.leadPool.findUnique({ where: { queryKey }, select: { fetchedAt: true } })
      if (pool && pool.fetchedAt > recentSince) continue

      const token = await this.limits.acquireFetchLock(queryKey, LOCK_TTL_SECONDS)
      if (!token) {
        // Already being fetched (another profile with the same search, or the user): wait on that job.
        const running = await this.limits.getLockedJob(queryKey)
        if (running) jobIds.push(running)
        continue
      }
      const jobId = buildFetchJobId(queryKey, freshMinutes)
      await this.limits.setLockedJob(queryKey, jobId, LOCK_TTL_SECONDS)
      try {
        await this.queue.add(
          {
            queryKey,
            platform,
            keywords: this.searchTermsFor(profile, platform),
            subreddits: platform === 'REDDIT' ? profile.subreddits : [],
            topicKeywords: profile.topicKeywords,
            ...this.localJobData(profile, platform),
            lockToken: token,
          },
          jobId,
        )
      } catch (err) {
        await this.limits.releaseFetchLock(queryKey, token)
        throw err
      }
      jobIds.push(jobId)
    }
    return jobIds
  }

  /** Where a fetch job is. A job no longer in the queue completed (completed jobs are removed after an hour, failed ones after a day). */
  async fetchState(jobId: string): Promise<'running' | 'completed' | 'failed'> {
    const job = await this.queue.getJob(jobId)
    if (!job) return 'completed'
    const state = await job.getState()
    return state === 'completed' || state === 'failed' ? state : 'running'
  }

  /**
   * After each step of a scheduled search: adds the new buyers to the user's
   * leads, within the daily limit. Weaker leads only top up after the last step.
   */
  async attachScheduledResults(user: AuthUser, profile: SearchProfile, lastStep = true): Promise<number> {
    return this.attachPools(user, profile, profile.platforms, undefined, lastStep)
  }

  /** Turns whatever is saved for the profile's searches into the user's leads. */
  private async attachSavedPools(user: AuthUser, profile: SearchProfile): Promise<number> {
    return this.attachPools(user, profile, profile.platforms)
  }

  private async getOwnedProfile(userId: string, profileId: string) {
    const profile = await prisma.searchProfile.findFirst({ where: { id: profileId, userId } })
    if (!profile) throw new NotFoundException('Search profile not found')
    return profile
  }

  private queryKeyFor(profile: SearchProfile, platform: LeadPlatform) {
    return buildQueryKey(
      platform,
      this.searchTermsFor(profile, platform),
      profile.subreddits,
      profile.topicKeywords,
      localSearchPlan(profile),
    )
  }

  /** Reddit searches every keyword in one run; the others a few buyer phrases per run, in turns. */
  private searchTermsFor(profile: SearchProfile, platform: LeadPlatform): string[] {
    const { facebookQueries, linkedinQueries, xQueries } = leadFinderConfig()
    switch (platform) {
      case 'FACEBOOK':
        // The place-name phrases take some of the places, so turns are of what is left.
        return phrasesForRun(profile, Math.max(facebookQueries - localSearchPlan(profile).facebookQueries.length, 1))
      case 'LINKEDIN':
        return phrasesForRun(profile, Math.max(linkedinQueries - localSearchPlan(profile).facebookQueries.length, 1))
      case 'X':
        return phrasesForRun(profile, xQueries)
      default:
        return profile.keywords
    }
  }

  /** The location-aware part of a fetch job, only for the platform it applies to. */
  private localJobData(profile: SearchProfile, platform: LeadPlatform) {
    const plan = localSearchPlan(profile)
    if (platform === 'REDDIT') return { localSubreddits: plan.subreddits }
    if (platform === 'X') return { localPlace: plan.place }
    return { localFacebookQueries: plan.facebookQueries }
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

// The final check looks again at most this many times per pick (each time only at new posts).
const FINAL_CHECK_ROUNDS = 4
// A verdict is about the post and the business, so it is kept for a month.
const FINAL_CHECK_CACHE_SECONDS = 30 * 24 * 60 * 60

interface OwnedLeads {
  keys: Set<string>
  people: Set<string>
}

type SelectedPost = Prisma.SocialRawPostGetPayload<{ select: ReturnType<typeof rankedPostSelect> }>

/** Best match first, one post per person, without posts or people the user already has. */
function newPeople(posts: SelectedPost[], owned: OwnedLeads): SelectedPost[] {
  const fresh = posts.filter((p) => !owned.keys.has(p.dedupeKey) && !owned.people.has(personKey(p) ?? ''))
  return uniqueByPerson(uniqueByKey(fresh.sort(byMatch)))
}

/** The post fields used to rank and create leads from one query's posts. */
function rankedPostSelect(queryKey: string) {
  return {
    id: true,
    dedupeKey: true,
    platform: true,
    author: true,
    authorUrl: true,
    intentScore: true,
    title: true,
    body: true,
    source: true,
    poolLinks: { where: { queryKey }, select: { relevance: true } },
  } satisfies Prisma.SocialRawPostSelect
}

/** True when any search keyword contains one of the topics as whole words. */
export function matchesTopic(topics: string[], keywords: string[]): boolean {
  const pad = (v: string) => ` ${v.toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim()} `
  return topics.some((t) => pad(t).trim() !== '' && keywords.some((k) => pad(k).includes(pad(t))))
}
