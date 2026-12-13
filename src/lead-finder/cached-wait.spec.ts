const pool = { findUnique: jest.fn() }
jest.mock('../lib/prisma', () => ({ prisma: { leadPool: { findUnique: (...a: any[]) => pool.findUnique(...a) } } }))
jest.mock('./lead-classifier.service', () => ({ LeadClassifierService: class {} }))
jest.mock('./lead-finder-access', () => ({ assertLeadFinderAccess: jest.fn() }))

import { LeadFinderService } from './lead-finder.service'
import { buildCachedJobId, buildFetchJobId, cachedReadyAt, queryKeyFromJobId } from './query-key'

const user = { id: 'u1' }
const profile: any = { id: 'p1', platforms: ['REDDIT', 'FACEBOOK'], keywords: ['pmp'], subreddits: [], topicKeywords: ['pmp'], exclusions: [] }

function setup() {
  const store = new Map<string, string>()
  const redis: any = {
    getClient: () => ({
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      del: async (k: string) => void store.delete(k),
    }),
  }
  const queue: any = { add: jest.fn(), getJob: jest.fn().mockResolvedValue(undefined) }
  const limits: any = { takeUserFetch: jest.fn(), acquireFetchLock: jest.fn().mockResolvedValue('t'), setLockedJob: jest.fn() }
  const service: any = new LeadFinderService(queue, limits, redis, {} as any)
  service.getOwnedProfile = async () => profile
  service.attachPools = jest.fn().mockResolvedValue(3)
  return { service, queue, store }
}

describe('search answered from saved posts', () => {
  const start = new Date('2026-12-04T10:00:00Z').getTime()
  beforeEach(() => {
    jest.useFakeTimers({ now: start })
    pool.findUnique.mockResolvedValue({ fetchedAt: new Date(start - 3600_000) })
  })
  afterEach(() => jest.useRealTimers())

  it('builds ids that are not mistaken for real fetch jobs', () => {
    expect(cachedReadyAt(buildCachedJobId('reddit_ab', start))).toBe(start)
    expect(queryKeyFromJobId(buildCachedJobId('reddit_ab', start))).toBe('reddit_ab')
    expect(cachedReadyAt(buildFetchJobId('reddit_ab', 720))).toBeNull()
  })

  it('waits 20-30 seconds, then shows leads and counts the search, with no fetch', async () => {
    const { service, queue, store } = setup()
    const res = await service.requestLeads(user, 'p1')
    expect(res.status).toBe('pending')
    const readyAt = cachedReadyAt(res.platforms[0].jobId)!
    expect(readyAt - start).toBeGreaterThanOrEqual(20_000)
    expect(readyAt - start).toBeLessThanOrEqual(30_000)
    expect(service.attachPools).not.toHaveBeenCalled()
    expect((await service.getFetchStatus(user, res.platforms[0].jobId, 'p1')).state).toBe('running')
    expect(store.has('lf:lastsearch:u1')).toBe(false)

    jest.setSystemTime(readyAt)
    const done = await service.getFetchStatus(user, res.platforms[0].jobId, 'p1')
    expect(done).toMatchObject({ state: 'completed', leadsAdded: 3, lastFetchedAt: new Date(start - 3600_000).toISOString() })
    expect(store.has('lf:lastsearch:u1')).toBe(true)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it('counts the search and saves its leads if the page was closed', async () => {
    const { service } = setup()
    await service.requestLeads(user, 'p1')
    jest.setSystemTime(start + 60_000)
    await expect(service.requestLeads(user, 'p1')).rejects.toThrow('update automatically')
    expect(service.attachPools).toHaveBeenCalledTimes(1)
  })

  it('attaches saved leads at once when the other platform is really fetched', async () => {
    const { service, queue } = setup()
    pool.findUnique.mockResolvedValueOnce({ fetchedAt: new Date(start) }).mockResolvedValueOnce(null)
    const res = await service.requestLeads(user, 'p1')
    expect(res.platforms.map((p: any) => p.status)).toEqual(['ready', 'pending'])
    expect(service.attachPools).toHaveBeenCalledTimes(1)
    expect(queue.add).toHaveBeenCalledTimes(1)
  })
})
