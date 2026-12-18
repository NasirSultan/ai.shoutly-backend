import { Injectable, Logger } from '@nestjs/common'
import { Cron, CronExpression } from '@nestjs/schedule'
import { LeadPlatform, Plan } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { MonitoringService } from '../monitoring/monitoring.service'
import { SearchProfilesService } from '../search-profiles/search-profiles.service'
import { AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE, currentRunStart } from './auto-search-schedule'
import { readSearchTimes, recordAutoRun } from './daily-search'
import { LeadFinderUser, hasLeadFinderAccess } from './lead-finder-access'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { LeadFinderService } from './lead-finder.service'
import { SEARCH_STEPS, leadFinderConfig } from './lead-finder.types'

export { AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE }

// A search fetched this recently (e.g. the user just searched) is not fetched again.
const SKIP_IF_FETCHED_WITHIN_MINUTES = 60
// Users searched at the same time; the fetch worker runs 4 fetches at a time.
const LANES = 2
// Longest wait for one user's fetches (Apify + AI) before counting them as failed.
const MAX_FETCH_WAIT_MS = 20 * 60_000
// Longest wait for the hourly Apify allowance before trying anyway.
const MAX_BUDGET_WAIT_MS = 65 * 60_000
const POLL_MS = 20_000
// A run stops starting new users after this, well before the next run.
const MAX_RUN_MS = 11 * 3_600_000
// Only one server runs each scheduled search. Renewed before each user, so a
// run that died with its server frees the lock and the catch-up finishes it.
const RUN_LOCK_SECONDS = 2 * 3_600
// The catch-up leaves the first minutes of a run to the 9 AM / 9 PM cron itself.
const CATCH_UP_AFTER_MS = 10 * 60_000
// How long a finished run is remembered (longer than the 12 hours between runs).
const DONE_SECONDS = 13 * 3_600
const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0)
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
 * location, and adds new buyers, up to 10 a day. Platforms are searched
 * cheapest first (SEARCH_STEPS), stopping once the day's leads are found.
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

  /**
   * A 9 AM / 9 PM run can be missed (server restarting or busy at that
   * minute). Every 10 minutes: if this slot's run hasn't finished, run it now.
   * Users already searched in this slot are skipped.
   */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'leadFinderAutoSearchCatchUp' })
  async catchUp() {
    if (process.env.LEAD_FINDER_AUTO_SEARCH === 'false' || this.running) return
    const slot = currentRunStart()
    const age = Date.now() - slot.getTime()
    if (age < CATCH_UP_AFTER_MS || age > MAX_RUN_MS) return
    if (await this.slotDone(slot)) return
    this.logger.warn(`Automatic lead search for ${slot.toISOString()} was missed or stopped, catching up`)
    await this.run()
  }

  /**
   * Called when the user opens Lead Finder: if this slot's search hasn't
   * reached them yet, searches for them now, in the background. Only for users
   * who have searched before (the first search stays a "Get leads" click).
   * Returns true when a search was started.
   */
  async ensureCurrentRun(user: LeadFinderUser): Promise<boolean> {
    if (process.env.LEAD_FINDER_AUTO_SEARCH === 'false' || user.isDemo) return false
    const slot = currentRunStart()
    const times = await readSearchTimes(this.redis, user.id)
    if (!times?.auto && !times?.lastManual) return false
    if (Math.max(time(times.auto?.at), time(times.lastManual)) >= slot.getTime()) return false
    if (!(await hasLeadFinderAccess(user))) return false
    if (!(await this.takeUserLock(user.id, slot))) return false
    void this.searchForUser(user, slot, true).catch((err) =>
      this.logger.error(`Search on open failed for user ${user.id}: ${(err as Error).message}`),
    )
    return true
  }

  async run(): Promise<AutoRunSummary | null> {
    const slot = currentRunStart()
    if (this.running || !(await this.takeRunLock(slot))) {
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
          await this.renewRunLock(slot)
          const result = await this.searchForUser(user, slot)
          if (!result) continue
          summary.users++
          summary.leadsAdded += result.added
          if (!result.ok) summary.failed++
        }
      }
      await Promise.all(Array.from({ length: LANES }, lane))
      if (next < users.length) this.logger.warn(`Automatic lead search: ran out of time, ${users.length - next} users not searched`)
      else await this.markSlotDone(slot)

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
        // Demo accounts get one manual search, never automatic ones.
        isDemo: false,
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

  /** null = nothing to search (no Website Analysis keywords yet), or already searched in this slot. */
  private async searchForUser(
    user: LeadFinderUser,
    slot: Date,
    locked = false,
  ): Promise<{ ok: boolean; added: number } | null> {
    if (!locked) {
      const times = await readSearchTimes(this.redis, user.id)
      if (time(times?.auto?.at) >= slot.getTime()) return null
      if (!(await this.takeUserLock(user.id, slot))) return null
    }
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
      const steps = SEARCH_STEPS.map((step) => step.filter((p) => profile.platforms.includes(p))).filter((s) => s.length)
      for (const [i, platforms] of steps.entries()) {
        try {
          if ((await this.leadFinder.leadsLeftToday(user)) <= 0) {
            this.logger.log(`Automatic search: user ${user.id} has today's leads, skipped ${steps.slice(i).flat().join(', ')}`)
            break
          }
          // Steps run one after another, so a user can take longer than the locks last.
          await this.renewLock(this.userLockKey(user.id, slot))
          if (!locked) await this.renewRunLock(slot)
          await this.waitForApifyBudget(platforms)
          const jobIds = await this.leadFinder.startScheduledFetch(profile, SKIP_IF_FETCHED_WITHIN_MINUTES, platforms)
          if (!(await this.waitFor(jobIds))) ok = false
          // Even after a failure: buyers from earlier searches may still be waiting.
          added += await this.leadFinder.attachScheduledResults(user, profile, i === steps.length - 1)
        } catch (err) {
          ok = false
          this.logger.error(`Automatic search (${platforms.join(', ')}) failed for profile ${profile.id}: ${(err as Error).message}`)
        }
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
  private async waitForApifyBudget(platforms: LeadPlatform[]) {
    const { facebookQueries } = leadFinderConfig()
    // Most calls one search can make: Reddit = main + local; Facebook = one per
    // query; LinkedIn and X = one run for all phrases.
    const needed: Partial<Record<LeadPlatform, number>> = { REDDIT: 2, FACEBOOK: facebookQueries, LINKEDIN: 1, X: 1 }
    const deadline = Date.now() + MAX_BUDGET_WAIT_MS
    for (;;) {
      let fits = true
      for (const platform of platforms) {
        if ((await this.limits.apifyCallsLeft(platform).catch(() => Infinity)) < (needed[platform] ?? 1)) fits = false
      }
      if (fits || Date.now() > deadline) return
      await sleep(POLL_MS)
    }
  }

  /** Fails open: if Redis is down this server runs the search anyway. */
  private async takeRunLock(slot: Date): Promise<boolean> {
    return this.setOnce(`lf:autosearch:${slot.toISOString()}`, RUN_LOCK_SECONDS)
  }

  private renewRunLock(slot: Date) {
    return this.renewLock(`lf:autosearch:${slot.toISOString()}`)
  }

  private async renewLock(key: string) {
    try {
      await this.redis.getClient().sendCommand(['EXPIRE', key, String(RUN_LOCK_SECONDS)])
    } catch {
      // Fails open, like the lock itself.
    }
  }

  /** One search per user per slot, whether started by the run or by opening the page. */
  private async takeUserLock(userId: string, slot: Date): Promise<boolean> {
    return this.setOnce(this.userLockKey(userId, slot), RUN_LOCK_SECONDS)
  }

  private userLockKey(userId: string, slot: Date) {
    return `lf:autosearch:user:${userId}:${slot.toISOString()}`
  }

  private async markSlotDone(slot: Date) {
    await this.setOnce(`lf:autosearch:done:${slot.toISOString()}`, DONE_SECONDS)
  }

  private async slotDone(slot: Date): Promise<boolean> {
    try {
      return !!(await this.redis.getClient().sendCommand(['GET', `lf:autosearch:done:${slot.toISOString()}`]))
    } catch {
      return true // Redis down: don't start extra runs
    }
  }

  private async setOnce(key: string, seconds: number): Promise<boolean> {
    try {
      const ok = await this.redis.getClient().sendCommand(['SET', key, '1', 'NX', 'EX', String(seconds)])
      return String(ok) === 'OK'
    } catch {
      return true
    }
  }
}
