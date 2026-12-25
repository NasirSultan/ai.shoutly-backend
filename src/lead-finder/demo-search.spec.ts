// An in-memory stand-in for the tables a search touches.
let leads: any[]
let demoSearchedAt: Date | null
let posts: any[]
const db: any = {
  user: {
    findUnique: jest.fn(async () => ({ demoSearchedAt })),
    updateMany: jest.fn(async ({ data }: any) => { demoSearchedAt ??= data.demoSearchedAt; return { count: 1 } }),
  },
  leadPool: { findUnique: jest.fn(), upsert: jest.fn() },
  leadPoolPost: { createMany: jest.fn() },
  searchProfile: { findMany: jest.fn() },
  finderLead: {
    count: jest.fn(async () => leads.length),
    findMany: jest.fn(async ({ skip = 0 }: any) => leads.slice(skip)),
    createMany: jest.fn(async ({ data }: any) => {
      const fresh = data.filter((d: any) => !leads.some((l) => l.dedupeKey === d.dedupeKey))
      leads.push(...fresh.map((d: any) => ({ id: d.dedupeKey, dedupeKey: d.dedupeKey, rawPost: { platform: d.dedupeKey[0] === 'f' ? 'FACEBOOK' : 'REDDIT', author: d.dedupeKey, authorUrl: null } })))
      return { count: fresh.length }
    }),
  },
  finderLeadProfile: { createMany: jest.fn() },
  socialRawPost: { findMany: jest.fn(async ({ where }: any) => (where.spamReason === null && !where.poolLinks?.none && !where.poolLinks?.some?.queryKey?.startsWith('saved_') ? posts : [])) },
  leadTeamPick: { findMany: jest.fn(async () => []) },
}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
jest.mock('./apify-switch', () => ({ ...jest.requireActual('./apify-switch'), usesApify: async () => true }))
jest.mock('./lead-finder-access', () => ({ assertLeadFinderAccess: jest.fn(), hasLeadFinderAccess: async () => true }))

import { LeadFinderAutoSearchService } from './lead-finder-auto-search.service'
import { LeadFinderService } from './lead-finder.service'
import { readSearchState } from './search-state'

const demo = { id: 'u1', role: 'USER', isDemo: true }
const makeProfile = (id: string, keyword: string): any => ({
  id, userId: 'u1', platforms: ['REDDIT'], keywords: [keyword], subreddits: [], topicKeywords: [keyword], exclusions: [], area: 'WORLDWIDE',
})
const post = (n: number) => ({
  id: `r${n}`, dedupeKey: `k${n}`, platform: 'REDDIT', author: `k${n}`, authorUrl: null, intentScore: 90, title: null, body: 'x', poolLinks: [{ relevance: 90 - n }],
})

describe('demo account lead search', () => {
  const profiles: Record<string, any> = { p1: makeProfile('p1', 'seo'), p2: makeProfile('p2', 'web design') }
  let jobState: string
  let service: any
  let queue: any
  let redis: any

  beforeEach(() => {
    delete process.env.LEAD_FINDER_UNLIMITED_SEARCHES
    leads = []
    demoSearchedAt = null
    jest.useFakeTimers({ now: new Date('2026-12-18T05:00:00Z') })
    posts = [0, 1, 2, 3, 4].map(post)
    jobState = 'active'
    const store = new Map<string, string>()
    redis = {
      getClient: () => ({
        get: async (k: string) => store.get(k) ?? null,
        set: async (k: string, v: string) => void store.set(k, v),
        del: async (k: string) => void store.delete(k),
      }),
    }
    queue = { add: jest.fn(), getJob: jest.fn(async () => ({ getState: async () => jobState, finishedOn: Date.now() })) }
    const limits = {
      takeUserFetch: jest.fn(),
      acquireFetchLock: jest.fn(async (k: string) => (store.set(`lf:lock:${k}`, 't'), 't')),
      releaseFetchLock: jest.fn(async (k: string) => void store.delete(`lf:lock:${k}`)),
      extendFetchLock: jest.fn(async () => undefined),
      isFetchLocked: jest.fn(async (k: string) => store.has(`lf:lock:${k}`)),
      setLockedJob: jest.fn(),
    }
    service = new LeadFinderService(queue, limits as any, redis, { scoreRelevance: async () => new Map(), finalCheck: async () => new Map() } as any)
    service.getOwnedProfile = async (_u: string, id: string) => profiles[id]
    db.leadPool.findUnique.mockResolvedValue(null)
    db.searchProfile.findMany.mockResolvedValue(Object.values(profiles))
  })

  const start = async (id = 'p1') => (await service.requestLeads(demo, id)).platforms[0].jobId
  const finish = async (state = 'completed') => {
    jobState = state
    await jest.advanceTimersByTimeAsync(60_000)
  }
  afterEach(() => jest.useRealTimers())

  it('gives 2 leads, then never searches again', async () => {
    const jobId = await start()
    await finish()
    expect(await service.getFetchStatus(demo, jobId, 'p1')).toMatchObject({ state: 'completed', leadsAdded: 2 })
    expect(leads).toHaveLength(2)
    expect(demoSearchedAt).not.toBeNull()
    jest.setSystemTime(Date.now() + 2 * 86_400_000)
    for (const id of ['p1', 'p2']) await expect(service.requestLeads(demo, id)).rejects.toThrow('one lead search')
    expect(leads).toHaveLength(2)
    expect(queue.add).toHaveBeenCalledTimes(1)
  })

  it('a failed search can be tried again', async () => {
    const jobId = await start()
    posts = []
    await finish('failed')
    expect((await service.getFetchStatus(demo, jobId, 'p1')).state).toBe('failed')
    expect(demoSearchedAt).toBeNull()
    expect((await service.requestLeads(demo, 'p1')).status).toBe('pending')
  })

  it('a search that finds nothing counts as used', async () => {
    await start()
    posts = []
    await finish()
    await expect(service.requestLeads(demo, 'p1')).rejects.toThrow('one lead search')
  })

  it('cannot start a second search with another profile while one runs', async () => {
    await start('p1')
    expect(await service.isSearching('u1')).toBe(true)
    await expect(service.requestLeads(demo, 'p2')).rejects.toThrow('still running')
    await finish()
    expect(await service.isSearching('u1')).toBe(false)
    expect(queue.add).toHaveBeenCalledTimes(1)
  })

  it('finishes and counts the search when the client closed the page', async () => {
    await start()
    expect(demoSearchedAt).toBeNull()
    await finish() // nobody polls
    expect(demoSearchedAt).not.toBeNull()
    expect(leads).toHaveLength(2)
  })

  it('reports one search, with no automatic ones', async () => {
    expect(await readSearchState(redis, demo)).toMatchObject({ searchesLeftToday: 1, nextAutoSearchAt: null })
    demoSearchedAt = new Date()
    expect(await readSearchState(redis, demo)).toMatchObject({ searchesLeftToday: 0, nextAutoSearchAt: null })
    const auto = new LeadFinderAutoSearchService(service, {} as any, {} as any, redis, {} as any)
    expect(await auto.ensureCurrentRun(demo)).toBe(false)
  })

  it('normal users keep their limits and never touch the demo fields', async () => {
    db.user.findUnique.mockClear()
    db.user.updateMany.mockClear()
    const normal = { id: 'u1', role: 'USER' }
    const jobId = (await service.requestLeads(normal, 'p1')).platforms[0].jobId
    await finish()
    expect(await service.getFetchStatus(normal, jobId, 'p1')).toMatchObject({ leadsAdded: 5 })
    expect(db.user.findUnique).not.toHaveBeenCalled()
    expect(db.user.updateMany).not.toHaveBeenCalled()
    expect(await readSearchState(redis, normal)).toMatchObject({ searchesLeftToday: 0, searchBlockedBy: 'gap' })
  })
})
