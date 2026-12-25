const db: any = {
  finderLead: { count: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
  finderLeadProfile: { createMany: jest.fn() },
  socialRawPost: { findMany: jest.fn() },
  leadTeamPick: { findMany: jest.fn() },
  leadPool: { findUnique: jest.fn(), upsert: jest.fn() },
  leadPoolPost: { createMany: jest.fn() },
}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))
jest.mock('./apify-switch', () => ({ ...jest.requireActual('./apify-switch'), usesApify: async () => true }))
jest.mock('./lead-classifier.service', () => ({ LeadClassifierService: class {} }))

import { LeadFinderService, matchesTopic } from './lead-finder.service'

const profile: any = { id: 'p1', platforms: ['REDDIT'], subreddits: [], keywords: ['pmp exam prep'], topicKeywords: ['pmp exam prep'], exclusions: [], area: 'WORLDWIDE' }
const post = (n: number, relevance: number) => ({
  id: `r${n}`, dedupeKey: `k${n}`, platform: 'REDDIT', author: `a${n}`, authorUrl: null, intentScore: 60, title: null, body: 'x', poolLinks: [{ relevance }],
})

describe('lead limit and team picks', () => {
  let leads: string[]
  // Posts marked possible spam, returned only to the spam query
  let spamPosts: ReturnType<typeof post>[]
  const isSpamQuery = (args: any) => args?.where?.spamReason?.not === null
  // Buyers of other searches: not scored yet, or scored for this business (none, except in the tests about them)
  const isUnscoredQuery = (args: any) => !!args?.where?.poolLinks?.none
  const isSavedQuery = (args: any) => isUnscoredQuery(args) || !!args?.where?.poolLinks?.some?.queryKey?.startsWith('saved_')
  const classifier = { scoreRelevance: jest.fn(), finalCheck: jest.fn() }
  const service: any = new LeadFinderService({} as any, {} as any, {} as any, classifier as any)
  // A whole search, with nothing new fetched from Apify.
  service.startFetches = async () => []
  const attach = async (role?: string, p = profile) =>
    (await service.searchInSteps({ id: 'u1', role }, p, { reuseMinutes: 0, stepWaitMs: 0, pollMs: 0 })).leadsAdded

  beforeEach(() => {
    // A local .env may lift the daily cap for manual testing; these tests check the cap.
    delete process.env.LEAD_FINDER_UNLIMITED_SEARCHES
    leads = []
    db.finderLead.count.mockImplementation(async () => leads.length)
    db.finderLead.findMany.mockImplementation(async () => 
      leads.map((k) => ({ dedupeKey: k, id: k, rawPost: { platform: 'REDDIT', author: `a${k.slice(1)}`, authorUrl: null } })),
    )
    db.finderLead.createMany.mockImplementation(async ({ data }: any) => {
      const fresh = data.filter((d: any) => !leads.includes(d.dedupeKey))
      leads.push(...fresh.map((d: any) => d.dedupeKey))
      return { count: fresh.length }
    })
    db.leadTeamPick.findMany.mockResolvedValue([])
    spamPosts = []
    const normal = Array.from({ length: 15 }, (_, i) => post(i, 60 + i))
    db.socialRawPost.findMany.mockImplementation(async (args: any) => (isSpamQuery(args) ? spamPosts : isSavedQuery(args) ? [] : normal))
    // Final check: keeps everything unless a test says otherwise
    classifier.finalCheck.mockReset().mockResolvedValue(new Map())
  })

  describe('final check before leads are given', () => {
    it('replaces a clear "no" with the next best buyer and keeps "unsure"', async () => {
      classifier.finalCheck.mockImplementation(
        async (posts: any[]) => new Map(posts.map((p) => [p.id, p.id === 'r14' ? 'no' : p.id === 'r13' ? 'unsure' : 'yes'])),
      )
      expect(await attach()).toBe(10)
      expect(leads).not.toContain('k14')
      expect(leads).toContain('k13')
      // The next best buyer (k4) took the free place
      expect(leads).toContain('k4')
      // Only the new post was checked the second time
      expect(classifier.finalCheck.mock.calls[1][0].map((p: any) => p.id)).toEqual(['r4'])
    })

    it('keeps every lead when the check fails', async () => {
      classifier.finalCheck.mockResolvedValue(new Map())
      expect(await attach()).toBe(10)
      expect(leads[0]).toBe('k14')
    })
  })

  it('adds at most 10, best first, and nothing more from the second platform', async () => {
    expect(await attach()).toBe(10)
    expect(leads[0]).toBe('k14')
    expect(leads).not.toContain('k4')
    expect(await attach()).toBe(0)
  })

  it('the 9 PM run only adds what the 9 AM run left of the 10', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-08T15:40:00Z'), doNotFake: ['nextTick', 'setImmediate'] })
    try {
      leads = ['k100', 'k101', 'k102', 'k103']
      db.finderLead.findMany.mockClear()
      expect(await attach()).toBe(6)
      const counted = db.finderLead.findMany.mock.calls.flatMap((c: any) => c[0]?.where?.AND ?? []).find((w: any) => w.createdAt)
      expect(counted.createdAt.gte.toISOString()).toBe('2026-12-08T03:30:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not limit admins', async () => {
    expect(await attach('SUPERADMIN')).toBe(15)
  })

  it('adds related team picks first, inside the 10, and not twice', async () => {
    db.leadTeamPick.findMany.mockResolvedValue([100, 101, 102, 103, 104].map((n) => ({ topics: ['pmp'], rawPost: post(n, 20) })))
    expect(await attach()).toBe(10)
    expect(leads.slice(0, 5)).toEqual(['k100', 'k101', 'k102', 'k103', 'k104'])
    expect(await attach()).toBe(0)
    expect(leads).toHaveLength(10)
  })

  it('skips team picks when the search is about something else', async () => {
    db.leadTeamPick.findMany.mockResolvedValue([{ topics: ['aws'], rawPost: post(100, 20) }])
    await attach()
    expect(leads).not.toContain('k100')
  })

  it('strict profiles take only direct requests and no weaker top-up', async () => {
    db.socialRawPost.findMany.mockClear()
    db.socialRawPost.findMany.mockResolvedValue([])
    await attach(undefined, { ...profile, strict: true })
    const queries = db.socialRawPost.findMany.mock.calls.map((c: any) => c[0]).filter((q: any) => !isSavedQuery(q))
    // The lead query and the possible-spam query, no weaker top-up
    expect(queries).toHaveLength(2)
    expect(queries[0].where).toMatchObject({ directRequest: true, spamReason: null })
    expect(queries[1].where).toMatchObject({ directRequest: true, spamReason: { not: null } })
  })

  it('keeps possible spam out of the 10 and adds at most 5 of it to the hidden view', async () => {
    spamPosts = Array.from({ length: 8 }, (_, i) => post(200 + i, 90))
    // The "N new" count is the real leads only.
    expect(await attach()).toBe(10)
    expect(leads.filter((k) => Number(k.slice(1)) >= 200)).toHaveLength(5)
    // The daily count ignores possible spam.
    const newToday = db.finderLead.findMany.mock.calls.flatMap((c: any) => c[0]?.where?.AND ?? []).find((w: any) => w.createdAt)
    expect(newToday.rawPost).toEqual({ spamReason: null })
  })

  it('never makes normal leads from possible spam', async () => {
    await attach()
    const leadQueries = db.socialRawPost.findMany.mock.calls.filter((c: any) => !isSpamQuery(c[0]))
    expect(leadQueries.length).toBeGreaterThan(0)
    leadQueries.forEach((c: any) => expect(c[0].where.spamReason).toBeNull())
  })

  it('never takes advice posts, in the main search or the top-up', async () => {
    db.socialRawPost.findMany.mockClear()
    db.socialRawPost.findMany.mockResolvedValue([])
    await attach()
    // Saved buyers (new, scored), own search, possible spam, top-up (own, saved)
    expect(db.socialRawPost.findMany).toHaveBeenCalledTimes(6)
    db.socialRawPost.findMany.mock.calls.forEach((c: any) => expect(c[0].where.directRequest).toBe(true))
  })

  it('adds one lead per person, now and in a later search', async () => {
    const same = [post(1, 70), post(2, 95), post(3, 80)].map((p) => ({ ...p, author: 'Sam', authorUrl: null }))
    db.socialRawPost.findMany.mockImplementation(async (args: any) => (isSpamQuery(args) || isSavedQuery(args) ? [] : same))
    db.finderLead.findMany.mockImplementation(async () =>
      leads.map((k) => ({ dedupeKey: k, id: k, rawPost: { platform: 'REDDIT', author: 'Sam', authorUrl: null } })),
    )
    expect(await attach()).toBe(1)
    expect(leads).toEqual(['k2'])
    expect(await attach()).toBe(0)
  })

  describe('buyers saved by other searches', () => {
    let own: ReturnType<typeof post>[]
    let others: ReturnType<typeof post>[]
    let scores: Record<string, number>

    beforeEach(() => {
      own = [post(1, 80), post(2, 75), post(3, 70)]
      others = Array.from({ length: 12 }, (_, i) => post(50 + i, 0))
      scores = Object.fromEntries(others.map((p, i) => [p.id, i < 9 ? 90 - i : 10]))
      const linked = new Map<string, number>()
      db.leadPoolPost.createMany.mockReset().mockImplementation(async ({ data }: any) => {
        data.forEach((l: any) => linked.set(l.rawPostId, l.relevance))
      })
      classifier.scoreRelevance.mockReset().mockImplementation(async (posts: any[]) => new Map(posts.map((p) => [p.id, scores[p.id]])))
      db.socialRawPost.findMany.mockReset().mockImplementation(async (args: any) => {
        if (isSpamQuery(args)) return []
        if (isUnscoredQuery(args)) return others.filter((p) => !linked.has(p.id))
        const min = args.where.poolLinks.some.relevance.gte
        const scored = others.filter((p) => linked.has(p.id)).map((p) => ({ ...p, poolLinks: [{ relevance: linked.get(p.id)! }] }))
        return (isSavedQuery(args) ? scored : own).filter((p) => p.poolLinks[0].relevance >= min)
      })
    })

    it('come first, best match first; the own search fills what is left, never above 10', async () => {
      own = [...own, post(4, 65)]
      expect(await attach()).toBe(10)
      expect(leads).toEqual(['k50', 'k51', 'k52', 'k53', 'k54', 'k55', 'k56', 'k57', 'k58', 'k1'])
      expect(await attach()).toBe(0)
      expect(classifier.scoreRelevance).toHaveBeenCalledTimes(1)
    })

    it('for a local business, skip posts known to be from elsewhere', async () => {
      const place = (placeCountry: string | null) => ({ placeCity: null, placeState: null, placeCountry })
      others = others.slice(0, 3).map((p, i) => ({ ...p, ...place(['India', 'United States', null][i]) }))
      const local = { ...profile, area: 'COUNTRY', country: 'India', placeNames: { nearby: [], state: [], country: ['india'] }, localSubreddits: [] }
      db.finderLead.updateMany = jest.fn()
      const findLeads = db.finderLead.findMany.getMockImplementation()
      db.finderLead.findMany.mockImplementation(async (args: any) =>
        (await findLeads(args)).map((l: any) => ({ ...l, locationMatch: 'UNKNOWN', rawPost: { ...l.rawPost, ...place(null) } })))
      await attach(undefined, local)
      expect(leads).toEqual(expect.arrayContaining(['k50', 'k52']))
      expect(leads).not.toContain('k51')
    })

    it('are left out when unrelated', async () => {
      scores = Object.fromEntries(others.map((p) => [p.id, 10]))
      expect(await attach()).toBe(3)
    })

    it('are only recent direct buyers, never spam', async () => {
      await attach()
      const where = db.socialRawPost.findMany.mock.calls.map((c: any) => c[0]).find(isUnscoredQuery).where
      expect(where).toMatchObject({ platform: 'REDDIT', classification: 'GENUINE_LEAD', directRequest: true, spamReason: null })
      expect(Math.round((Date.now() - where.postedAt.gte.getTime()) / 86_400_000)).toBe(7)
    })

    it('skip posts and people the user already has', async () => {
      leads = ['k50']
      others[1] = { ...others[1], author: 'a50' }
      await attach()
      const scored = classifier.scoreRelevance.mock.calls[0][0].map((p: any) => p.id)
      expect(scored).not.toContain('r50')
      expect(scored).not.toContain('r51')
    })

    it('do not break the search when the AI is down', async () => {
      classifier.scoreRelevance.mockResolvedValue(new Map())
      expect(await attach()).toBe(3)
    })
  })

  it('matches whole words only', () => {
    expect(matchesTopic(['pmp'], ['best PMP course'])).toBe(true)
    expect(matchesTopic(['pmp'], ['pmpx course'])).toBe(false)
    expect(matchesTopic([''], ['pmp'])).toBe(false)
  })
})
