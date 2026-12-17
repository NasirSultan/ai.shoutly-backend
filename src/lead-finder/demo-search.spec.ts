// An in-memory stand-in for the tables a search touches.
let leads: any[]
let demoSearchedAt: Date | null
let posts: any[]
const db: any = {
  user: {
    findUnique: jest.fn(async () => ({ demoSearchedAt })),
    updateMany: jest.fn(async ({ data }: any) => { demoSearchedAt ??= data.demoSearchedAt; return { count: 1 } }),
  },
  leadPool: { findUnique: jest.fn() },
  searchProfile: { findMany: jest.fn() },
  finderLead: {
    count: jest.fn(async () => leads.length),
    findMany: jest.fn(async ({ skip = 0 }: any) => leads.slice(skip)),
    createMany: jest.fn(async ({ data }: any) => {
      const fresh = data.filter((d: any) => !leads.some((l) => l.dedupeKey === d.dedupeKey))
      leads.push(...fresh.map((d: any) => ({ id: d.dedupeKey, dedupeKey: d.dedupeKey, rawPost: { platform: d.dedupeKey[0] === 'f' ? 'FACEBOOK' : 'REDDIT', author: d.dedupeKey, authorUrl: null } })))
      return { count: fresh.length }
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = leads.length
      leads = leads.filter((l) => !where.id.in.includes(l.id))
      return { count: before - leads.length }
    }),
  },
  finderLeadProfile: { createMany: jest.fn() },
  socialRawPost: { findMany: jest.fn(async ({ where }: any) => (where.spamReason === null ? posts : [])) },
  leadTeamPick: { findMany: jest.fn(async () => []) },
}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
jest.mock('./lead-finder-access', () => ({ assertLeadFinderAccess: jest.fn(), hasLeadFinderAccess: async () => true }))

import { LeadFinderAutoSearchService } from './lead-finder-auto-search.service'
import { LeadFinderService } from './lead-finder.service'
import { readSearchState } from './search-state'

const demo = { id: 'u1', role: 'USER', isDemo: true }
const makeProfile = (id: string, keyword: string): any => ({
  id, userId: 'u1', platforms: ['REDDIT'], keywords: [keyword], subreddits: [], topicKeywords: [keyword], exclusions: [],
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
    const limits = { takeUserFetch: jest.fn(), acquireFetchLock: jest.fn(async () => 't'), setLockedJob: jest.fn() }
    service = new LeadFinderService(queue, limits as any, redis, { scoreRelevance: async () => new Map(), finalCheck: async () => new Map() } as any)
    service.getOwnedProfile = async (_u: string, id: string) => profiles[id]
    db.leadPool.findUnique.mockResolvedValue(null)
    db.searchProfile.findMany.mockResolvedValue(Object.values(profiles))
  })

  const start = async (id = 'p1') => (await service.requestLeads(demo, id)).platforms[0].jobId
  const finish = () => {
    jobState = 'completed'
    db.leadPool.findUnique.mockResolvedValue({ fetchedAt: new Date(0) })
  }

  it('gives 2 leads, then never searches again', async () => {
    const jobId = await start()
    finish()
    expect(await service.getFetchStatus(demo, jobId, 'p1')).toMatchObject({ state: 'completed', leadsAdded: 2 })
    expect(leads).toHaveLength(2)
    expect(demoSearchedAt).not.toBeNull()
    expect(await service.getFetchStatus(demo, jobId, 'p1')).toMatchObject({ leadsAdded: 0 })
    for (const id of ['p1', 'p2']) await expect(service.requestLeads(demo, id)).rejects.toThrow('one lead search')
    expect(leads).toHaveLength(2)
    expect(queue.add).toHaveBeenCalledTimes(1)
  })

  it('stays at 2 even days later and with polls finishing together', async () => {
    const jobId = await start()
    finish()
    await Promise.all([1, 2, 3].map(() => service.getFetchStatus(demo, jobId, 'p1')))
    expect(leads).toHaveLength(2)
    jest.useFakeTimers({ now: Date.now() + 2 * 86_400_000 })
    await service.getFetchStatus(demo, jobId, 'p1')
    jest.useRealTimers()
    expect(leads).toHaveLength(2)
  })

  it('a failed search can be tried again', async () => {
    const jobId = await start()
    jobState = 'failed'
    posts = []
    expect((await service.getFetchStatus(demo, jobId, 'p1')).state).toBe('failed')
    expect(demoSearchedAt).toBeNull()
    expect((await service.requestLeads(demo, 'p1')).status).toBe('pending')
  })

  it('a search that finds nothing counts as used', async () => {
    const jobId = await start()
    finish()
    posts = []
    await service.getFetchStatus(demo, jobId, 'p1')
    await expect(service.requestLeads(demo, 'p1')).rejects.toThrow('one lead search')
  })

  it('cannot start a second search with another profile while one runs', async () => {
    await start('p1')
    await expect(service.requestLeads(demo, 'p2')).rejects.toThrow('still running')
    expect(queue.add).toHaveBeenCalledTimes(1)
  })

  it('counts a finished search when the client closed the page, but not a running one', async () => {
    await start()
    await service.settleDemoSearch(demo)
    expect(demoSearchedAt).toBeNull()
    finish()
    await service.settleDemoSearch(demo)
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
    finish()
    expect(await service.getFetchStatus(normal, jobId, 'p1')).toMatchObject({ leadsAdded: 5 })
    expect(db.user.findUnique).not.toHaveBeenCalled()
    expect(db.user.updateMany).not.toHaveBeenCalled()
    expect((await readSearchState(redis, normal)).nextAutoSearchAt).toEqual(expect.any(String))
  })
})
