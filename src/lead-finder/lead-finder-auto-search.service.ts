import { Injectable, Logger } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { LeadPlatform, Plan, SearchProfile } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { MonitoringService } from '../monitoring/monitoring.service'
import { SearchProfilesService } from '../search-profiles/search-profiles.service'
import { AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE } from './auto-search-schedule'
import { recordAutoRun } from './daily-search'
import { LeadFinderUser, hasLeadFinderAccess } from './lead-finder-access'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { LeadFinderService } from './lead-finder.service'
import { leadFinderConfig } from './lead-finder.types'

export { AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE }

// A search fetched this recently (e.g. the user just searched) is not fetched again.
const SKIP_IF_FETCHED_WITHIN_MINUTES = 60
// Users searched at the same time; the fetch worker also runs 2 at a time.
const LANES = 2
// Longest wait for one user's fetches (Apify + AI) before counting them as failed.
const MAX_FETCH_WAIT_MS = 20 * 60_000
// Longest wait for the hourly Apify allowance before trying anyway.
const MAX_BUDGET_WAIT_MS = 65 * 60_000
const POLL_MS = 20_000
// A run stops starting new users after this, well before the next run.
const MAX_RUN_MS = 11 * 3_600_000
// Only one server runs each scheduled search.
const RUN_LOCK_SECONDS = 11 * 3_600
// Same plans as lead-finder-access.ts; hasLeadFinderAccess makes the final check.
const PAID_PLANS: Plan[] = [Plan.BUSINESS, Plan.AUTOPILOT, Plan.GROWTH]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface AutoRunSummary {
  users: number
  failed: number
  leadsAdded: number
}

/**
 * At 9 AM and 9 PM IST, finds leads for every user with Lead Finder access:
 * rebuilds their profile from their latest Website Analysis keywords and
 * location, searches Reddit/Facebook, and adds up to 10 new buyers.
 * Each user's result is recorded: if it failed, "Get leads" turns on for them
 * (see daily-search.ts).
 * Off when LEAD_FINDER_AUTO_SEARCH=false, and with the other crons when
 * DISABLE_BACKGROUND_JOBS=true (no ScheduleModule).
 */
@Injectable()
export class LeadFinderAutoSearchService {
  private readonly logger = new Logger(LeadFinderAutoSearchService.name)
  private running = false

  constructor(
    private readonly leadFinder: LeadFinderService,
    private readonly profiles: SearchProfilesService,
    private readonly limits: LeadFinderLimitsService,
    private readonly redis: RedisService,
    private readonly monitoring: MonitoringService,
  ) {}

  @Cron(AUTO_SEARCH_CRON, { name: 'leadFinderAutoSearch', timeZone: AUTO_SEARCH_TIMEZONE })
  async scheduledRun() {
    if (process.env.LEAD_FINDER_AUTO_SEARCH === 'false') {
      void this.monitoring.heartbeat('leadFinderAutoSearch')
      return
    }
    await this.run()
  }

  async run(): Promise<AutoRunSummary | null> {
    if (this.running || !(await this.takeRunLock())) {
      this.logger.warn('Automatic lead search already running, skipped')
      return null
    }
    this.running = true
    const startedAt = Date.now()
    try {
      const users = await this.eligibleUsers()
      const summary: AutoRunSummary = { users: 0, failed: 0, leadsAdded: 0 }
      let next = 0
      const lane = async () => {
        while (next < users.length && Date.now() - startedAt < MAX_RUN_MS) {
          const user = users[next++]
          const result = await this.searchForUser(user)
          if (!result) continue
          summary.users++
          summary.leadsAdded += result.added
          if (!result.ok) summary.failed++
        }
      }
      await Promise.all(Array.from({ length: LANES }, lane))
      if (next < users.length) this.logger.warn(`Automatic lead search: ran out of time, ${users.length - next} users not searched`)

      const minutes = Math.round((Date.now() - startedAt) / 60_000)
      this.logger.log(
        `Automatic lead search: ${summary.users} users, ${summary.failed} failed, ${summary.leadsAdded} new leads (${minutes} min)`,
      )
      void this.monitoring.heartbeat('leadFinderAutoSearch')
      return summary
    } finally {
      this.running = false
    }
  }

  /** Users with a paid Lead Finder plan, plus admins who have set Lead Finder up. */
  private async eligibleUsers(): Promise<LeadFinderUser[]> {
    const candidates = await prisma.user.findMany({
      where: {
        OR: [
          { subscriptions: { some: { isActive: true, isTrial: false, plan: { in: PAID_PLANS } } } },
          { role: 'SUPERADMIN', searchProfiles: { some: { active: true } } },
        ],
      },
      select: { id: true, role: true },
      orderBy: { createdAt: 'asc' },
    })
    const users: LeadFinderUser[] = []
    for (const u of candidates) if (await hasLeadFinderAccess(u)) users.push(u)
    return users
  }

  /** null = nothing to search (no Website Analysis keywords yet). */
  private async searchForUser(user: LeadFinderUser): Promise<{ ok: boolean; added: number } | null> {
    try {
      // Picks up keyword and location changes, and creates the profile for a new user.
      await this.profiles.syncAutoProfile(user)
    } catch (err) {
      this.logger.warn(`Automatic search: could not refresh the profile of user ${user.id}: ${(err as Error).message}`)
    }
    const profiles = await prisma.searchProfile.findMany({
      where: { userId: user.id, active: true, NOT: { platforms: { isEmpty: true } }, keywords: { isEmpty: false } },
      orderBy: { createdAt: 'asc' },
    })
    if (!profiles.length) return null

    let ok = true
    let added = 0
    for (const profile of profiles) {
      try {
        await this.waitForApifyBudget(profile)
        const jobIds = await this.leadFinder.startScheduledFetch(profile, SKIP_IF_FETCHED_WITHIN_MINUTES)
        if (!(await this.waitFor(jobIds))) ok = false
        // Even after a failure: buyers from earlier searches may still be waiting.
        added += await this.leadFinder.attachScheduledResults(user, profile)
      } catch (err) {
        ok = false
        this.logger.error(`Automatic search failed for profile ${profile.id}: ${(err as Error).message}`)
      }
    }
    await recordAutoRun(this.redis, user.id, ok)
    return { ok, added }
  }

  /** True when every fetch completed; false when one failed or took too long. */
  private async waitFor(jobIds: string[]): Promise<boolean> {
    const deadline = Date.now() + MAX_FETCH_WAIT_MS
    let pending = jobIds
    let ok = true
    while (pending.length) {
      if (Date.now() > deadline) return false
      await sleep(POLL_MS)
      const states = await Promise.all(pending.map((id) => this.leadFinder.fetchState(id).catch(() => 'running' as const)))
      if (states.includes('failed')) ok = false
      pending = pending.filter((_, i) => states[i] === 'running')
    }
    return ok
  }

  /**
   * Apify allows `apifyCallsPerHour` per platform (manual searches included).
   * Waits until one more search fits, so a big run spreads over the hour
   * instead of failing.
   */
  private async waitForApifyBudget(profile: SearchProfile) {
    const { facebookQueries } = leadFinderConfig()
    // Most calls one search can make: Reddit = main + local; Facebook = one per query.
    const needed: Partial<Record<LeadPlatform, number>> = { REDDIT: 2, FACEBOOK: facebookQueries }
    const deadline = Date.now() + MAX_BUDGET_WAIT_MS
    for (;;) {
      let fits = true
      for (const platform of profile.platforms) {
        if ((await this.limits.apifyCallsLeft(platform).catch(() => Infinity)) < (needed[platform] ?? 1)) fits = false
      }
      if (fits || Date.now() > deadline) return
      await sleep(POLL_MS)
    }
  }

  /** Fails open: if Redis is down this server runs the search anyway. */
  private async takeRunLock(): Promise<boolean> {
    try {
      const slot = new Date().toISOString().slice(0, 13)
      const ok = await this.redis
        .getClient()
        .sendCommand(['SET', `lf:autosearch:${slot}`, '1', 'NX', 'EX', String(RUN_LOCK_SECONDS)])
      return String(ok) === 'OK'
    } catch {
      return true
    }
  }
}
