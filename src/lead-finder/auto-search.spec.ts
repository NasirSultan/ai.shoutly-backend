const db: any = { user: { findMany: jest.fn() }, searchProfile: { findMany: jest.fn() } }
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
const access = jest.fn()
jest.mock('./lead-finder-access', () => ({ hasLeadFinderAccess: (u: any) => access(u) }))
const recorded: Record<string, boolean> = {}
jest.mock('./daily-search', () => ({ recordAutoRun: async (_r: any, userId: string, ok: boolean) => { recorded[userId] = ok } }))

import { CronTime } from 'cron'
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
    delete process.env.LEAD_FINDER_AUTO_SEARCH
    leadFinder = {
      startScheduledFetch: jest.fn(async (p: any) => [`job-${p.id}`]),
      fetchState: jest.fn(async () => 'completed'),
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

  it('can be turned off', async () => {
    process.env.LEAD_FINDER_AUTO_SEARCH = 'false'
    await service.scheduledRun()
    expect(db.user.findMany).not.toHaveBeenCalled()
  })

  it('is scheduled at 9 AM and 9 PM India time', () => {
    const time = new CronTime(AUTO_SEARCH_CRON, AUTO_SEARCH_TIMEZONE)
    const first = time.getNextDateFrom(new Date('2026-12-08T00:00:00Z'))
    const second = time.getNextDateFrom(first.toJSDate())
    expect(first.toUTC().toISO()).toBe('2026-12-08T03:30:00.000Z')
    expect(second.toUTC().toISO()).toBe('2026-12-08T15:30:00.000Z')
  })
})
