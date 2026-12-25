const pool = { findUnique: jest.fn() }
jest.mock('../lib/prisma', () => ({ prisma: { leadPool: { findUnique: (...a: any[]) => pool.findUnique(...a) } } }))
jest.mock('./lead-classifier.service', () => ({ LeadClassifierService: class {} }))
jest.mock('./lead-finder-access', () => ({ assertLeadFinderAccess: jest.fn() }))
let apifyOn = true
jest.mock('./apify-switch', () => ({ ...jest.requireActual('./apify-switch'), usesApify: async () => apifyOn }))
let left: number
jest.mock('./lead-limit', () => ({
  hasNoLimits: (u: any) => u.role === 'SUPERADMIN',
  leadsLeftToday: async (u: any) => (u.role === 'SUPERADMIN' ? Infinity : left),
  leadLimit: jest.fn(),
  newLeadsSince: jest.fn(),
}))

import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { LeadFinderService } from './lead-finder.service'

const user = { id: 'u1' }
const profile: any = {
  id: 'p1', area: 'WORLDWIDE', platforms: ['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X'],
  keywords: ['seo'], subreddits: [], topicKeywords: ['seo'], exclusions: [], facebookPhrases: [],
}

/** Enough of Redis for the lock, the limits and the progress. */
function fakeRedis() {
  const store = new Map<string, string>()
  const client = {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => void store.set(k, v),
    sendCommand: async ([cmd, key, ...args]: string[]) => {
      if (cmd === 'GET') return store.get(key) ?? null
      if (cmd === 'SET') return args.includes('NX') && store.has(key) ? null : (store.set(key, args[0]), 'OK')
      if (cmd === 'EVAL') return store.delete(args[1]) ? 1 : 0 // release lock
      return 1
    },
  }
  return { store, redis: { getClient: () => client } as any }
}

describe('"Get leads": saved buyers first, then the cheapest platforms', () => {
  // What each step finds; a fetch in `failing` fails
  let saved: number
  let perStep: number[]
  let failing: string[]
  let queued: any[]
  let service: any
  let store: Map<string, string>

  const add = (found: number) => {
    const added = Math.min(found, left)
    left -= added
    return added
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-18T05:00:00Z') }) // 10:30 AM IST
    delete process.env.LEAD_FINDER_UNLIMITED_SEARCHES
    left = 10
    apifyOn = true
    saved = 0
    perStep = [0, 0, 0]
    failing = []
    queued = []
    pool.findUnique.mockReset().mockResolvedValue(null)
    const fake = fakeRedis()
    store = fake.store
    const queue = {
      // The worker frees the search's lock when it ends.
      add: jest.fn(async (data: any) => {
        queued.push(data)
        store.delete(`lf:lock:${data.queryKey}`)
      }),
      getJob: jest.fn(async (id: string) => ({
        getState: async () => (failing.some((p) => id.startsWith(p.toLowerCase())) ? 'failed' : 'completed'),
      })),
    }
    service = new LeadFinderService(queue as any, new LeadFinderLimitsService(fake.redis), fake.redis, {} as any)
    service.getOwnedProfile = async () => profile
    service.attachSavedBuyers = jest.fn(async () => add(saved))
    service.attachPools = jest.fn(async () => add(perStep[service.attachPools.mock.calls.length - 1] ?? 0))
    service.attachTopUp = jest.fn(async () => 0)
  })
  afterEach(() => jest.useRealTimers())

  const searched = () => queued.map((d) => d.platform)
  const search = async () => {
    const res = await service.requestLeads(user, 'p1')
    await jest.advanceTimersByTimeAsync(60_000)
    return res
  }
  const status = async (res: any) =>
    Object.fromEntries(
      await Promise.all(res.platforms.map(async (p: any) => [p.platform, await service.getFetchStatus(user, p.jobId, 'p1')])),
    )

  it('uses no Apify when saved buyers fill the day', async () => {
    saved = 12
    const res = await search()
    expect(searched()).toEqual([])
    const s = await status(res)
    expect(s.REDDIT).toMatchObject({ state: 'completed', skipped: true, leadsAdded: 10 })
    expect(s.REDDIT.searchedAt).toBeTruthy()
    expect(s.FACEBOOK).toMatchObject({ state: 'completed', skipped: true, leadsAdded: 0 })
  })

  it('Apify off for the user: saved buyers only, no Apify, and a real search time', async () => {
    apifyOn = false
    saved = 4
    perStep = [5, 5, 5]
    const res = await service.requestLeads(user, 'p1')
    await jest.advanceTimersByTimeAsync(40_000)
    expect((await status(res)).REDDIT.state).toBe('running') // still "searching" after 40 s
    await jest.advanceTimersByTimeAsync(40_000)
    expect(searched()).toEqual([])
    expect(service.attachPools).not.toHaveBeenCalled()
    const s = await status(res)
    expect(s.REDDIT).toMatchObject({ state: 'completed', skipped: true, leadsAdded: 4 })
    expect(s.FACEBOOK).toMatchObject({ state: 'completed', skipped: true, leadsAdded: 0 })
  })

  it('Apify off and no saved buyers: 0 new leads, still no Apify', async () => {
    apifyOn = false
    await search()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(searched()).toEqual([])
    expect(left).toBe(10)
  })

  it('5 saved + 5 from X, Reddit and LinkedIn: Facebook is skipped', async () => {
    saved = 5
    perStep = [2, 3, 9]
    const res = await search()
    expect(searched()).toEqual(['REDDIT', 'X', 'LINKEDIN'])
    expect(left).toBe(0)
    const s = await status(res)
    expect(Object.values(s).reduce((sum: number, p: any) => sum + p.leadsAdded, 0)).toBe(10)
    expect(s.FACEBOOK).toMatchObject({ state: 'completed', skipped: true })
    expect(service.attachTopUp).not.toHaveBeenCalled()
  })

  it('searches Facebook last, and tops up only at the end', async () => {
    perStep = [1, 1, 1]
    await search()
    expect(searched()).toEqual(['REDDIT', 'X', 'LINKEDIN', 'FACEBOOK'])
    expect(service.attachTopUp).toHaveBeenCalledTimes(1)
  })

  it('allows a second search after 6 hours, without Facebook, and no third', async () => {
    perStep = [1, 1, 1, 1, 1, 1]
    await search()
    await expect(service.requestLeads(user, 'p1')).rejects.toThrow('You can search again at 4:30 PM (IST)')

    jest.setSystemTime(new Date('2026-12-18T11:30:00Z'))
    queued = []
    const second = await search()
    expect(searched()).toEqual(['REDDIT', 'X', 'LINKEDIN'])
    expect((await status(second)).FACEBOOK).toMatchObject({ state: 'completed', skipped: true })

    jest.setSystemTime(new Date('2026-12-18T20:00:00Z'))
    await expect(service.requestLeads(user, 'p1')).rejects.toThrow("used today's searches")

    // Next day, 9 AM IST: everything again
    jest.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    queued = []
    await search()
    expect(searched()).toContain('FACEBOOK')
  })

  it('admins search every platform each time, as often as they like', async () => {
    saved = 10
    perStep = [10, 10, 10]
    const admin = { id: 'u1', role: 'SUPERADMIN' }
    for (let i = 0; i < 3; i++) {
      queued = []
      await service.requestLeads(admin, 'p1')
      await jest.advanceTimersByTimeAsync(60_000)
      expect(searched()).toEqual(['REDDIT', 'X', 'LINKEDIN', 'FACEBOOK'])
    }
  })

  it('refuses when the day already has its 10 leads', async () => {
    left = 0
    await expect(service.requestLeads(user, 'p1')).rejects.toThrow("all of today's new leads")
    expect(service.attachSavedBuyers).not.toHaveBeenCalled()
  })

  it('a search where every platform failed does not count', async () => {
    failing = ['reddit', 'x', 'linkedin', 'facebook']
    const s = await status(await search())
    expect(Object.values(s).map((p: any) => p.state)).toEqual(['failed', 'failed', 'failed', 'failed'])
    queued = []
    await search() // allowed at once
    expect(searched()).toEqual(['REDDIT', 'X', 'LINKEDIN']) // Facebook was tried already today
  })

  it('goes on to the next platforms when one fails or the saved buyers do', async () => {
    service.attachSavedBuyers = jest.fn(async () => { throw new Error('AI down') })
    failing = ['reddit']
    const s = await status(await search())
    expect(searched()).toHaveLength(4)
    expect(s.REDDIT.state).toBe('failed')
    expect(s.X).toMatchObject({ state: 'completed', skipped: false })
    expect(s.X.searchedAt).toBeTruthy()
  })

  it('uses posts of the same search again when another user fetched them recently', async () => {
    pool.findUnique.mockResolvedValue({ fetchedAt: new Date() })
    await search()
    expect(searched()).toEqual([])
    // Facebook wasn't paid for, so today's Facebook search is still free.
    expect([...store.keys()].some((k) => k.startsWith('lf:facebook:'))).toBe(false)
  })

  it('a second click while searching joins the same search', async () => {
    const first = await service.requestLeads(user, 'p1')
    const second = await service.requestLeads(user, 'p1')
    expect(second.platforms).toEqual(first.platforms)
    expect((await status(first)).FACEBOOK.state).toBe('running')
    await jest.advanceTimersByTimeAsync(60_000)
    expect(service.attachSavedBuyers).toHaveBeenCalledTimes(1)
  })

  it('two clicks at the same moment start one search', async () => {
    const both = await Promise.allSettled([service.requestLeads(user, 'p1'), service.requestLeads(user, 'p1')])
    await jest.advanceTimersByTimeAsync(60_000)
    expect(both.some((r) => r.status === 'fulfilled')).toBe(true)
    expect(service.attachSavedBuyers).toHaveBeenCalledTimes(1)
  })

  it('shows a search whose server stopped as failed, and lets the user search again', async () => {
    service.searchInSteps = jest.fn(() => new Promise(() => undefined))
    const res = await service.requestLeads(user, 'p1')
    store.delete('lf:lock:user_u1') // expired: nobody renews it
    expect((await status(res)).REDDIT.state).toBe('failed')
    expect((await service.requestLeads(user, 'p1')).status).toBe('pending')
  })

  it('does not know searches of another kind or profile', async () => {
    await expect(service.getFetchStatus(user, 'reddit_abc-123', 'p1')).rejects.toThrow('does not belong')
  })
})
