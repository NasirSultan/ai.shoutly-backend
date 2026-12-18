const db: any = { user: { findMany: jest.fn() }, searchProfile: { findMany: jest.fn() } }
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
const access = jest.fn()
jest.mock('./lead-finder-access', () => ({ hasLeadFinderAccess: (u: any) => access(u) }))
const recorded: Record<string, boolean> = {}
const times: Record<string, any> = {}
jest.mock('./daily-search', () => ({
  recordAutoRun: async (_r: any, userId: string, ok: boolean) => { recorded[userId] = ok },
  readSearchTimes: async (_r: any, userId: string) => times[userId] ?? { auto: null, lastManual: null },
}))

import { CronJob } from 'cron'
import { AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE, LeadFinderAutoSearchService } from './lead-finder-auto-search.service'

const profile = (id: string, userId: string) => ({ id, userId, platforms: ['REDDIT'], keywords: ['seo'] })

describe('automatic lead search', () => {
  let leadFinder: any
  let profiles: any
  let limits: any
  let redis: any
  let service: LeadFinderAutoSearchService

  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers()
    for (const k of Object.keys(recorded)) delete recorded[k]
    for (const k of Object.keys(times)) delete times[k]
    delete process.env.LEAD_FINDER_AUTO_SEARCH
    leadFinder = {
      startScheduledFetch: jest.fn(async (p: any) => [`job-${p.id}`]),
      fetchState: jest.fn(async () => 'completed'),
      leadsLeftToday: jest.fn(async () => 10),
      attachScheduledResults: jest.fn(async () => 3),
    }
    profiles = { syncAutoProfile: jest.fn(async () => ({})) }
    limits = { apifyCallsLeft: jest.fn(async () => 30) }
    redis = { getClient: () => ({ sendCommand: jest.fn(async () => 'OK') }) }
    service = new LeadFinderAutoSearchService(leadFinder, profiles, limits, redis, { heartbeat: jest.fn() } as any)
    db.user.findMany.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }])
    db.searchProfile.findMany.mockImplementation(async ({ where }: any) => [profile(`p-${where.userId}`, where.userId)])
    access.mockImplementation(async (u: any) => u.id !== 'u3')
  })
  afterEach(() => jest.useRealTimers())

  const run = async () => {
    const result = service.run()
    await jest.runAllTimersAsync()
    return result
  }

  it('refreshes each paying user profile, searches, and adds their leads', async () => {
    const result = await run()
    expect(profiles.syncAutoProfile.mock.calls.map((c: any) => c[0].id).sort()).toEqual(['u1', 'u2'])
    expect(result).toEqual({ users: 2, failed: 0, leadsAdded: 6 })
    expect(recorded).toEqual({ u1: true, u2: true })
  })

  it('records a failed search so "Get leads" turns on for that user only', async () => {
    leadFinder.fetchState.mockImplementation(async (id: string) => (id === 'job-p-u1' ? 'failed' : 'completed'))
    const result = await run()
    expect(result?.failed).toBe(1)
    expect(recorded).toEqual({ u1: false, u2: true })
    // Saved buyers are still added after a failure.
    expect(leadFinder.attachScheduledResults).toHaveBeenCalledTimes(2)
  })

  it('counts a search that never finishes as failed', async () => {
    leadFinder.fetchState.mockImplementation(async (id: string) => (id === 'job-p-u2' ? 'running' : 'completed'))
    await run()
    expect(recorded).toEqual({ u1: true, u2: false })
  })

  it('waits for the Apify hourly allowance before searching', async () => {
    let checks = 0
    limits.apifyCallsLeft.mockImplementation(async () => (++checks > 3 ? 30 : 0))
    await run()
    expect(checks).toBeGreaterThan(3)
    expect(leadFinder.startScheduledFetch).toHaveBeenCalledTimes(2)
  })

  describe('cheapest platforms first', () => {
    const searched = () => leadFinder.startScheduledFetch.mock.calls.map((c: any) => c[2])
    beforeEach(() => {
      db.user.findMany.mockResolvedValue([{ id: 'u1' }])
      db.searchProfile.findMany.mockResolvedValue([{ ...profile('p1', 'u1'), platforms: ['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X'] }])
    })

    it('goes on to LinkedIn, then Facebook, while places are left', async () => {
      await run()
      expect(searched()).toEqual([['REDDIT', 'X'], ['LINKEDIN'], ['FACEBOOK']])
      // Weaker leads only top up after the last step.
      expect(leadFinder.attachScheduledResults.mock.calls.map((c: any) => c[2])).toEqual([false, false, true])
    })

    it('does not search Facebook once the day is full', async () => {
      leadFinder.leadsLeftToday.mockResolvedValueOnce(10).mockResolvedValueOnce(4).mockResolvedValueOnce(0)
      await run()
      expect(searched()).toEqual([['REDDIT', 'X'], ['LINKEDIN']])
      expect(recorded).toEqual({ u1: true })
    })

    it('searches nothing when the day is already full', async () => {
      leadFinder.leadsLeftToday.mockResolvedValue(0)
      await run()
      expect(searched()).toEqual([])
      expect(recorded).toEqual({ u1: true })
    })

    it('still searches the next platforms after one fails', async () => {
      leadFinder.startScheduledFetch.mockRejectedValueOnce(new Error('down'))
      await run()
      expect(searched()).toHaveLength(3)
      expect(recorded).toEqual({ u1: false })
    })

    it('skips platforms the profile does not use', async () => {
      db.searchProfile.findMany.mockResolvedValue([{ ...profile('p1', 'u1'), platforms: ['FACEBOOK'] }])
      await run()
      expect(searched()).toEqual([['FACEBOOK']])
    })
  })

  it('skips users with nothing to search', async () => {
    db.searchProfile.findMany.mockResolvedValue([])
    expect(await run()).toEqual({ users: 0, failed: 0, leadsAdded: 0 })
    expect(recorded).toEqual({})
  })

  it('runs once when another server already started it', async () => {
    redis.getClient = () => ({ sendCommand: jest.fn(async () => null) })
    expect(await run()).toBeNull()
    expect(leadFinder.startScheduledFetch).not.toHaveBeenCalled()
  })

  it('skips users already searched in this run window', async () => {
    times.u1 = { auto: { at: new Date().toISOString(), ok: true }, lastManual: null }
    const result = await run()
    expect(result?.users).toBe(1)
    expect(recorded).toEqual({ u2: true })
  })

  it('catches up a missed run once, and not when it already finished', async () => {
    const store = new Map<string, string>()
    redis.getClient = () => ({
      sendCommand: jest.fn(async ([cmd, key]: string[]) => {
        if (cmd === 'GET') return store.get(key) ?? null
        if (cmd === 'SET') return store.has(key) ? null : (store.set(key, '1'), 'OK')
        return 1
      }),
    })
    jest.setSystemTime(new Date('2026-12-10T16:00:00Z')) // 30 min after the 9 PM IST run
    const first = service.catchUp()
    await jest.runAllTimersAsync()
    await first
    expect(leadFinder.startScheduledFetch).toHaveBeenCalledTimes(2)
    expect(store.has('lf:autosearch:done:2026-12-10T15:30:00.000Z')).toBe(true)
    await service.catchUp()
    expect(leadFinder.startScheduledFetch).toHaveBeenCalledTimes(2)
  })

  it('leaves the first minutes to the scheduled run', async () => {
    jest.setSystemTime(new Date('2026-12-10T15:33:00Z'))
    await service.catchUp()
    expect(db.user.findMany).not.toHaveBeenCalled()
  })

  it('searches on page open only when this window missed the user', async () => {
    jest.setSystemTime(new Date('2026-12-10T16:00:00Z'))
    times.u1 = { auto: { at: '2026-12-10T03:31:00Z', ok: true }, lastManual: null }
    times.u2 = { auto: { at: '2026-12-10T15:31:00Z', ok: true }, lastManual: null }
    expect(await service.ensureCurrentRun({ id: 'u1' })).toBe(true)
    expect(await service.ensureCurrentRun({ id: 'u2' })).toBe(false) // already searched
    expect(await service.ensureCurrentRun({ id: 'u9' })).toBe(false) // never searched: first search is a click
    await jest.runAllTimersAsync()
    expect(recorded).toEqual({ u1: true })
  })

  it('can be turned off', async () => {
    process.env.LEAD_FINDER_AUTO_SEARCH = 'false'
    await service.scheduledRun()
    expect(db.user.findMany).not.toHaveBeenCalled()
  })

  it('is scheduled at 9 AM and 9 PM India time', () => {
    // The same CronJob @nestjs/schedule creates (CronTime alone ignores the
    // time zone and follows the machine's own).
    jest.setSystemTime(new Date('2026-12-08T00:00:00Z'))
    const job = CronJob.from({ cronTime: AUTO_SEARCH_CRON, timeZone: AUTO_SEARCH_TIMEZONE, onTick: () => {}, start: false })
    expect(job.nextDates(2).map((d) => d.toUTC().toISO())).toEqual(['2026-12-08T03:30:00.000Z', '2026-12-08T15:30:00.000Z'])
  })
})
