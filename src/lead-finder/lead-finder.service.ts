import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { FinderLeadStatus, LeadLocationMatch, LeadPlatform, Prisma, SearchProfile } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { recordDailySearch, searchBlockedMessage } from './daily-search'
import { LeadClassifierService } from './lead-classifier.service'
import { LeadFetchQueue } from './lead-fetch.queue'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { SEARCH_STEPS, leadFinderConfig } from './lead-finder.types'
import { hasNoLimits, leadLimit, leadsLeftToday, newLeadsSince } from './lead-limit'
import { LeadFinderUser, assertLeadFinderAccess } from './lead-finder-access'
import { buildFetchJobId, buildQueryKey, normalizeTerms, phrasesForRun, savedBuyersKey } from './query-key'
import { PlatformProgress, SearchProgress, parseSearchJobId, readProgress, saveProgress, searchJobId } from './search-progress'
import { ListLeadsDto } from './dto/list-leads.dto'
import { localSearchPlan, matchLocation, matchesForFilter, readPlaceNames, recomputeLocationMatches } from './location'
import { copyCounts } from './spam-groups'
import { byMatch, personKey, shareLeads, uniqueByKey, uniqueByPerson, visibleLeads } from './lead-selection'
import { UpdateLeadDto } from './dto/update-lead.dto'
import { readSearchState } from './search-state'
import { LEADS_PAGE_SIZE, dropdownCounts, leadsPage, leadsPageSkip } from './pagination'
import { dateRanges, selectedDateFilter, selectedDateRange } from './date-filter'
import { cleanSearch, searchWhere } from './search'
import { DEMO_SEARCH_USED_MESSAGE, recordDemoSearch } from '../demo-accounts/demo'
import { APIFY_OFF_WAIT_MAX_SECONDS, APIFY_OFF_WAIT_MIN_SECONDS, usesApify } from './apify-switch'

type AuthUser = LeadFinderUser

/** Longer than the slowest expected fetch (Apify run + AI), so the lock can't expire mid-fetch. */
const LOCK_TTL_SECONDS = 600
// One "Get leads" search per user at a time. Renewed while it runs, so a search
// that died with its server counts as failed within this time.
const USER_SEARCH_LOCK_SECONDS = 120
const USER_SEARCH_RENEW_MS = 30_000
// The page stops polling after 10 minutes; this keeps three steps within that.
const USER_STEP_WAIT_MS = 3 * 60_000
const USER_STEP_POLL_MS = 3_000
const SEARCH_FAILED_MESSAGE = 'Search failed. Please try again in a moment.'
const SEARCH_RUNNING_MESSAGE = 'Your lead search is still running. Please wait for it to finish.'
const userSearchLock = (userId: string) => `user_${userId}`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
// Possible spam leads added per search (hidden view, outside the daily limit)
const MAX_SPAM_LEADS_PER_SEARCH = 5

export interface StepOptions {
  /** Posts of the same search fetched this recently are used again, without Apify */
  reuseMinutes: number
  /** Longest wait for one step's fetches before they count as failed */
  stepWaitMs: number
  pollMs: number
  beforeStep?: (platforms: LeadPlatform[]) => Promise<void>
  /** After each step; `last` = the search ends here */
  onStep?: (platforms: SearchProgress['platforms'], last: boolean) => Promise<void>
}

export interface StepsResult {
  leadsAdded: number
  /** Platforms whose fetch completed (or was recent enough to use again) */
  completed: LeadPlatform[]
  failed: LeadPlatform[]
  /** At least one platform was really fetched */
  fetched: boolean
  /** An admin turned Apify off for this user: only saved posts were used */
  apifyOff?: boolean
  /** The user has all the leads they can get today */
  full: boolean
}

interface StartedFetch {
  platform: LeadPlatform
  /** null = nothing to wait for */
  jobId: string | null
  /** Facebook, when the user's one Facebook search of the day is used */
  skip?: boolean
}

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
   * POST /lead-finder/fetch: starts a search in the background and returns one
   * job id per platform to poll (see searchInSteps for what it does).
   */
  async requestLeads(user: AuthUser, profileId: string) {
    // Each fetch costs Apify runs and AI calls, so it is checked here, not only in the UI.
    await assertLeadFinderAccess(user)
    const profile = await this.getOwnedProfile(user.id, profileId)

    // Clicked again while searching (or in another tab): show the running search.
    const running = await this.runningSearch(user.id)
    if (running) {
      if (running.profileId === profile.id) return this.fetchResponse(profile, running)
      throw new HttpException(SEARCH_RUNNING_MESSAGE, HttpStatus.TOO_MANY_REQUESTS)
    }

    const daily = await readSearchState(this.redis, user)
    if (daily.searchesLeftToday === 0) {
      throw new HttpException(user.isDemo ? DEMO_SEARCH_USED_MESSAGE : searchBlockedMessage(daily), HttpStatus.TOO_MANY_REQUESTS)
    }
    await this.limits.takeUserFetch(user.id)
    const lock = await this.limits.acquireFetchLock(userSearchLock(user.id), USER_SEARCH_LOCK_SECONDS)
    if (!lock) throw new HttpException(SEARCH_RUNNING_MESSAGE, HttpStatus.TOO_MANY_REQUESTS)

    const progress: SearchProgress = {
      startedAt: Date.now(),
      profileId: profile.id,
      platforms: Object.fromEntries(profile.platforms.map((p) => [p, { state: 'running', leadsAdded: 0 }])),
      finished: false,
      searchedAt: null,
    }
    try {
      await saveProgress(this.redis, user.id, progress)
    } catch (err) {
      await this.limits.releaseFetchLock(userSearchLock(user.id), lock)
      throw err
    }
    void this.runUserSearch(user, profile, progress, lock)
    return this.fetchResponse(profile, progress)
  }

  private fetchResponse(profile: SearchProfile, progress: SearchProgress) {
    const platforms: PlatformFetchState[] = profile.platforms.map((platform) => ({
      platform,
      status: 'pending',
      jobId: searchJobId(platform, progress.startedAt),
      lastFetchedAt: null,
    }))
    return { profileId: profile.id, status: 'pending' as const, platforms, searchedAt: progress.searchedAt }
  }

  /** Runs one "Get leads" search to its end, whether or not the page is still open. Never throws. */
  private async runUserSearch(user: AuthUser, profile: SearchProfile, progress: SearchProgress, lock: string): Promise<void> {
    const lockKey = userSearchLock(user.id)
    const renew = setInterval(() => {
      this.limits.extendFetchLock(lockKey, USER_SEARCH_LOCK_SECONDS).catch(() => undefined)
    }, USER_SEARCH_RENEW_MS)
    try {
      const result = await this.searchInSteps(user, profile, {
        reuseMinutes: leadFinderConfig().reuseMinutes,
        stepWaitMs: USER_STEP_WAIT_MS,
        pollMs: USER_STEP_POLL_MS,
        onStep: async (platforms, last) => {
          Object.assign(progress.platforms, platforms)
          // The last step is saved below, together with "this search is counted".
          if (!last) await saveProgress(this.redis, user.id, progress)
        },
      })
      if (!result.fetched && !result.failed.length) {
        // Everything came from saved posts: takes as long as a short real search
        // (a full one when Apify is off for this user).
        const { cachedWaitMinSeconds, cachedWaitMaxSeconds } = leadFinderConfig()
        const [min, max] = result.apifyOff
          ? [APIFY_OFF_WAIT_MIN_SECONDS, APIFY_OFF_WAIT_MAX_SECONDS]
          : [cachedWaitMinSeconds, cachedWaitMaxSeconds]
        const readyAt = progress.startedAt + (min + Math.random() * Math.max(max - min, 0)) * 1000
        await sleep(Math.max(readyAt - Date.now(), 0))
      }
      // A search where every platform failed doesn't count, so the user can try again.
      if (result.full || result.completed.length || !result.failed.length) progress.searchedAt = await this.recordSearch(user)
      this.logger.log(
        `Search for user ${user.id}: ${result.leadsAdded} new leads, searched ${result.completed.join(', ') || 'saved buyers only'}` +
          (result.failed.length ? `, failed ${result.failed.join(', ')}` : ''),
      )
    } catch (err) {
      this.logger.error(`Search for user ${user.id} failed: ${(err as Error).message}`)
    } finally {
      clearInterval(renew)
      for (const p of Object.values(progress.platforms)) if (p.state === 'running') p.state = 'failed'
      progress.finished = true
      await saveProgress(this.redis, user.id, progress).catch((err) =>
        this.logger.error(`Could not save the search of user ${user.id}: ${(err as Error).message}`),
      )
      await this.limits.releaseFetchLock(lockKey, lock).catch(() => undefined)
    }
  }

  /** The user's search that is going on now, or null. */
  private async runningSearch(userId: string): Promise<SearchProgress | null> {
    const progress = await readProgress(this.redis, userId)
    if (!progress || progress.finished) return null
    // No lock: the server it ran on stopped.
    return (await this.limits.isFetchLocked(userSearchLock(userId))) ? progress : null
  }

  /** Whether a search is going on for this user (the admin's demo list). */
  async isSearching(userId: string): Promise<boolean> {
    return !!(await this.runningSearch(userId))
  }

  /**
   * One search for one profile, cheapest first, stopping as soon as the user has
   * their leads for the day:
   *  1. buyers any user's search already found (no Apify),
   *  2. then each group of SEARCH_STEPS; Facebook at most once a day per user.
   * Admins have no limits, so their search goes through every platform.
   * What Apify finds is saved for every later search, of any user.
   */
  async searchInSteps(user: AuthUser, profile: SearchProfile, options: StepOptions): Promise<StepsResult> {
    const result: StepsResult = { leadsAdded: 0, completed: [], failed: [], fetched: false, full: false }
    const checkFull = async () => (result.full = (await leadsLeftToday(user)) <= 0)
    const steps = SEARCH_STEPS.map((step) => step.filter((p) => profile.platforms.includes(p))).filter((s) => s.length)
    const report = async (states: Map<LeadPlatform, PlatformProgress['state']>, leadsAdded: number, last: boolean) => {
      const parts = [...states].map(([platform, state], i) => [platform, { state, leadsAdded: i === 0 ? leadsAdded : 0 }])
      await options.onStep?.(Object.fromEntries(parts), last)
    }

    // Leads not reported to the page yet
    let unreported = 0
    if (!(await checkFull())) {
      try {
        unreported = await this.attachSavedBuyers(user, profile)
        result.leadsAdded += unreported
      } catch (err) {
        this.logger.error(`Saved buyers for profile ${profile.id} failed: ${(err as Error).message}`)
      }
      await checkFull()
    }
    // Apify off for this user (admin switch): saved posts only.
    if (!result.full && !(await usesApify(user.id))) result.apifyOff = true
    if (result.full || result.apifyOff) {
      await report(new Map(steps.flat().map((p) => [p, 'skipped'])), unreported, true)
      return result
    }

    for (const [i, platforms] of steps.entries()) {
      const states = new Map<LeadPlatform, PlatformProgress['state']>()
      let added = 0
      try {
        await options.beforeStep?.(platforms)
        const fetches = await this.startFetches(user, profile, platforms, options.reuseMinutes)
        if (fetches.some((f) => f.jobId)) result.fetched = true
        await Promise.all(
          fetches.map(async ({ platform, jobId, skip }) => {
            const ok = !jobId || (await this.waitForFetch(jobId, options))
            states.set(platform, skip ? 'skipped' : ok ? 'completed' : 'failed')
          }),
        )
        // Even after a failure: an earlier search may have left buyers.
        added = await this.attachPools(user, profile)
      } catch (err) {
        this.logger.error(`Search (${platforms.join(', ')}) failed for profile ${profile.id}: ${(err as Error).message}`)
        for (const p of platforms) if (!states.has(p)) states.set(p, 'failed')
      }
      const last = (await checkFull()) || i === steps.length - 1
      // Still few open leads after everything: weaker ones fill in.
      if (last && !result.full) added += await this.attachTopUp(user, profile)
      result.leadsAdded += added
      for (const [p, state] of states) {
        if (state === 'completed') result.completed.push(p)
        if (state === 'failed') result.failed.push(p)
      }
      if (last) for (const p of steps.slice(i + 1).flat()) states.set(p, 'skipped')
      await report(states, unreported + added, last)
      unreported = 0
      if (last) break
    }
    return result
  }

  /** True when the fetch completed; false when it failed or took too long. */
  private async waitForFetch(jobId: string, { stepWaitMs, pollMs }: StepOptions): Promise<boolean> {
    const deadline = Date.now() + stepWaitMs
    for (;;) {
      const state = await this.fetchState(jobId).catch(() => 'running' as const)
      if (state !== 'running') return state === 'completed'
      if (Date.now() >= deadline) return false
      await sleep(pollMs)
    }
  }

  /** GET /lead-finder/fetch/:jobId?profileId=: how one platform of the user's search is doing. */
  async getFetchStatus(user: AuthUser, jobId: string, profileId: string) {
    const profile = await this.getOwnedProfile(user.id, profileId)
    const job = parseSearchJobId(jobId)
    if (!job || !profile.platforms.includes(job.platform)) {
      throw new NotFoundException('This fetch does not belong to the profile')
    }
    const { platform, startedAt } = job
    // Read before the progress: a search that ends in between is then seen as finished, not as stopped.
    const searching = await this.limits.isFetchLocked(userSearchLock(user.id))
    const progress = await readProgress(this.redis, user.id)
    const own = progress?.startedAt === startedAt && progress.profileId === profile.id ? progress : null
    const part = own?.platforms[platform]
    if (part?.state === 'running' && searching) return { jobId, platform, state: 'running' as const }
    if (!own || !part || part.state === 'failed' || part.state === 'running') {
      // The real reason is in the server's log; users get a plain message.
      return { jobId, platform, state: 'failed' as const, error: SEARCH_FAILED_MESSAGE, outdated: true }
    }
    return {
      jobId,
      platform,
      state: 'completed' as const,
      // Not searched: the day's leads were found without it, or Facebook was already searched today.
      skipped: part.state === 'skipped',
      leadsAdded: part.leadsAdded,
      lastFetchedAt: new Date(startedAt).toISOString(),
      // Set once the whole search is over and counted.
      searchedAt: own.searchedAt ?? undefined,
    }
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
    // Newest = the day the lead was found, not the day the post was written: the
    // app groups leads by found day ("Found today"), so each day stays together
    // instead of spreading over several pages.
    const newest: Prisma.FinderLeadOrderByWithRelationInput[] = [{ createdAt: 'desc' }]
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

  /**
   * Turns what this profile's searches found into the user's leads: only people
   * directly asking to buy or hire (never advice posts), one lead per person,
   * minus the profile's exclusion words. Existing leads are never reset (status
   * stays Replied/Dismissed).
   *
   * Up to `maxNewLeads` a day (9 AM to 9 AM IST), shared between the platforms;
   * places one can't fill go to the others.
   */
  private async attachPools(user: AuthUser, profile: SearchProfile): Promise<number> {
    const userId = user.id
    const { max, since } = leadLimit(user)
    const used = await newLeadsSince(userId, since)
    const notExcluded = exclusionFilter(profile)
    const searches = this.ownSearches(profile)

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
        true,
      ),
    )
    const added = await this.createLeads(userId, profile.id, [...known, ...best])

    // Possible spam that would otherwise be a lead goes to the hidden
    // "possible spam" view, outside the daily limit and the "N new" count.
    let spamAdded = 0
    for (const { select, leadPosts } of user.isDemo ? [] : searches) {
      spamAdded += await this.attachPossibleSpam(userId, profile.id, leadPosts, select, notExcluded)
    }
    await placeNewLeads(userId, profile, added + spamAdded)
    return added
  }

  /**
   * First step of a search, without Apify: our team's picks for the user, then
   * buyers found in the last `staleDays` by any user's search that fit this
   * business and aren't in the account yet.
   */
  private async attachSavedBuyers(user: AuthUser, profile: SearchProfile): Promise<number> {
    const { minScore, minRelevance } = leadFinderConfig()
    let room = await leadsLeftToday(user)
    let added = await this.attachTeamPicks(user.id, profile, room)
    room -= added
    const topic = topicOf(profile)
    if (room > 0 && topic.length) {
      const fits = savedBuyerFilter(profile)
      const owned = await this.ownedLeads(user.id)
      const found = await Promise.all(
        profile.platforms.map(async (platform) => {
          const key = savedBuyersKey(platform, topic)
          await this.scoreSavedBuyers(topic, platform, key, owned, fits)
          const posts = await prisma.socialRawPost.findMany({
            where: { ...savedBuyers(key, minRelevance), intentScore: { gte: minScore } },
            select: savedPostSelect(key),
          })
          return posts.filter(fits)
        }),
      )
      const ranked = newPeople(found.flat(), owned)
      const picked = await this.pickChecked(profile, (rejected) => ranked.filter((p) => !rejected.has(p.id)).slice(0, room))
      added += await this.createLeads(user.id, profile.id, picked)
    }
    await placeNewLeads(user.id, profile, added)
    return added
  }

  /**
   * Last resort, when the search is over: fewer than `minLeads` open leads are
   * topped up with the best buyers that missed the score thresholds (shown as
   * "lower match" in the list).
   */
  private async attachTopUp(user: AuthUser, profile: SearchProfile): Promise<number> {
    if (profile.strict) return 0
    const { minLeads, fillMinRelevance } = leadFinderConfig()
    const room = await leadsLeftToday(user)
    const open = await prisma.finderLead.count({ where: { AND: [visibleLeads(user.id), { status: { not: 'DISMISSED' } }] } })
    const places = Math.min(minLeads - open, room)
    if (places <= 0) return 0

    const notExcluded = exclusionFilter(profile)
    const fits = savedBuyerFilter(profile)
    const candidates: SelectedPost[] = []
    for (const { platform, queryKey, select } of this.ownSearches(profile)) {
      const own = await prisma.socialRawPost.findMany({
        where: {
          poolLinks: { some: { queryKey, relevance: { gte: fillMinRelevance } } },
          classification: 'GENUINE_LEAD',
          directRequest: true,
          spamReason: null,
        },
        select,
      })
      const key = savedBuyersKey(platform, topicOf(profile))
      const saved = await prisma.socialRawPost.findMany({ where: savedBuyers(key, fillMinRelevance), select: savedPostSelect(key) })
      candidates.push(...own.filter(notExcluded), ...saved.filter(fits))
    }
    const ranked = newPeople(candidates, await this.ownedLeads(user.id))
    const fill = await this.pickChecked(profile, (rejected) => ranked.filter((p) => !rejected.has(p.id)).slice(0, places))
    const added = await this.createLeads(user.id, profile.id, fill)
    await placeNewLeads(user.id, profile, added)
    return added
  }

  /** The profile's own search on each platform, and which of its posts are leads. */
  private ownSearches(profile: SearchProfile) {
    const { minScore, minRelevance } = leadFinderConfig()
    return profile.platforms.map((platform) => {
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
  }

  /**
   * Buyers saved by any search that weren't scored for this kind of business
   * yet: the AI scores how well each fits, and the score is kept, so a post is
   * scored once. Recent posts only; no Apify call.
   */
  private async scoreSavedBuyers(
    topic: string[],
    platform: LeadPlatform,
    key: string,
    owned: OwnedLeads,
    fits: (p: SavedPost) => boolean,
  ): Promise<void> {
    const { minScore, savedLeadsChecked } = leadFinderConfig()
    const posts = await prisma.socialRawPost.findMany({
      where: { ...recentBuyers(), platform, intentScore: { gte: minScore }, poolLinks: { none: { queryKey: key } } },
      select: savedPostSelect(key),
      orderBy: { postedAt: 'desc' },
      take: savedLeadsChecked,
    })
    const candidates = posts.filter((p) => fits(p) && !owned.keys.has(p.dedupeKey) && !owned.people.has(personKey(p) ?? ''))
    if (!candidates.length) return

    const scores = await this.classifier.scoreRelevance(candidates, topic)
    if (!scores.size) return
    const now = new Date()
    await prisma.leadPool.upsert({
      where: { queryKey: key },
      create: { queryKey: key, platform, fetchedAt: now },
      update: { fetchedAt: now },
    })
    await prisma.leadPoolPost.createMany({
      data: [...scores].map(([rawPostId, relevance]) => ({ queryKey: key, rawPostId, relevance })),
      skipDuplicates: true,
    })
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
      const fresh = await this.classifier.finalCheck(unchecked, topicOf(profile))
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
   * Starts a fetch for each platform, unless the same search ran in the last
   * `reuseMinutes` (then its posts are used, without Apify).
   */
  private async startFetches(
    user: AuthUser,
    profile: SearchProfile,
    platforms: LeadPlatform[],
    reuseMinutes: number,
  ): Promise<StartedFetch[]> {
    const { freshMinutes } = leadFinderConfig()
    const recentSince = new Date(Date.now() - reuseMinutes * 60_000)
    const fetches: StartedFetch[] = []
    for (const platform of platforms) {
      const queryKey = this.queryKeyFor(profile, platform)
      const pool = await prisma.leadPool.findUnique({ where: { queryKey }, select: { fetchedAt: true } })
      if (pool && pool.fetchedAt > recentSince) {
        fetches.push({ platform, jobId: null })
        continue
      }

      const token = await this.limits.acquireFetchLock(queryKey, LOCK_TTL_SECONDS)
      if (!token) {
        // Already being fetched for another user with the same search: wait on that job.
        fetches.push({ platform, jobId: await this.limits.getLockedJob(queryKey) })
        continue
      }
      const jobId = buildFetchJobId(queryKey, freshMinutes)
      try {
        if (platform === 'FACEBOOK' && !hasNoLimits(user) && !(await this.limits.takeDailyFacebookSearch(user.id))) {
          await this.limits.releaseFetchLock(queryKey, token)
          fetches.push({ platform, jobId: null, skip: true })
          continue
        }
        await this.limits.setLockedJob(queryKey, jobId, LOCK_TTL_SECONDS)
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
      fetches.push({ platform, jobId })
    }
    return fetches
  }

  /** Where a fetch job is. A job no longer in the queue completed (completed jobs are removed after an hour, failed ones after a day). */
  private async fetchState(jobId: string): Promise<'running' | 'completed' | 'failed'> {
    const job = await this.queue.getJob(jobId)
    if (!job) return 'completed'
    const state = await job.getState()
    return state === 'completed' || state === 'failed' ? state : 'running'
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
type SavedPost = Prisma.SocialRawPostGetPayload<{ select: ReturnType<typeof savedPostSelect> }>

/** What the business sells: what posts are scored against. */
const topicOf = (profile: SearchProfile) => (profile.topicKeywords.length ? profile.topicKeywords : profile.keywords)

function exclusionFilter(profile: SearchProfile) {
  const exclusions = normalizeTerms(profile.exclusions)
  return (p: { title: string | null; body: string }) => !matchesExclusion(`${p.title ?? ''}\n${p.body}`, exclusions)
}

/**
 * Which saved buyers may go to this profile. For a business that serves one
 * area, posts known to be from elsewhere are left out, so they can't use up
 * the places of its local search.
 */
function savedBuyerFilter(profile: SearchProfile) {
  const notExcluded = exclusionFilter(profile)
  const places = profile.area === 'WORLDWIDE' ? null : readPlaceNames(profile.placeNames)
  return (p: SavedPost) => notExcluded(p) && (!places || matchLocation(p, places) !== 'OUTSIDE')
}

/** Direct buyers of the last `staleDays`, found by any search. */
function recentBuyers() {
  return {
    classification: 'GENUINE_LEAD',
    directRequest: true,
    spamReason: null,
    postedAt: { gte: new Date(Date.now() - leadFinderConfig().staleDays * 86_400_000) },
  } satisfies Prisma.SocialRawPostWhereInput
}

/** Those scored at least `relevance` for one kind of business (savedBuyersKey). */
function savedBuyers(key: string, relevance: number) {
  return {
    ...recentBuyers(),
    poolLinks: { some: { queryKey: key, relevance: { gte: relevance } } },
  } satisfies Prisma.SocialRawPostWhereInput
}

/** New leads start as UNKNOWN: places them against the business location (none set: UNKNOWN is right). */
async function placeNewLeads(userId: string, profile: SearchProfile, added: number) {
  if (added > 0 && readPlaceNames(profile.placeNames)) await recomputeLocationMatches(userId, profile.placeNames)
}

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

/** The same, with where the author is. */
function savedPostSelect(queryKey: string) {
  return {
    ...rankedPostSelect(queryKey),
    placeCity: true,
    placeState: true,
    placeCountry: true,
  } satisfies Prisma.SocialRawPostSelect
}

/** True when any search keyword contains one of the topics as whole words. */
export function matchesTopic(topics: string[], keywords: string[]): boolean {
  const pad = (v: string) => ` ${v.toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim()} `
  return topics.some((t) => pad(t).trim() !== '' && keywords.some((k) => pad(k).includes(pad(t))))
}
