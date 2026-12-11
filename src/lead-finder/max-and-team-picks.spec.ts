const db: any = {
  finderLead: { count: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
  finderLeadProfile: { createMany: jest.fn() },
  socialRawPost: { findMany: jest.fn() },
  leadTeamPick: { findMany: jest.fn() },
}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))

import { LeadFinderService, matchesTopic } from './lead-finder.service'

const profile: any = { id: 'p1', platforms: ['REDDIT'], subreddits: [], keywords: ['pmp exam prep'], topicKeywords: ['pmp exam prep'], exclusions: [] }
const post = (n: number, relevance: number) => ({
  id: `r${n}`, dedupeKey: `k${n}`, platform: 'REDDIT', author: `a${n}`, authorUrl: null, intentScore: 60, title: null, body: 'x', poolLinks: [{ relevance }],
})

describe('lead limit and team picks', () => {
  let leads: string[]
  // Posts marked possible spam, returned only to the spam query
  let spamPosts: ReturnType<typeof post>[]
  const isSpamQuery = (args: any) => args?.where?.spamReason?.not === null
  const service: any = new LeadFinderService({} as any, {} as any, {} as any)
  const attach = (role?: string) => service.attachPools({ id: 'u1', role }, profile, ['REDDIT'])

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
    db.socialRawPost.findMany.mockImplementation(async (args: any) => (isSpamQuery(args) ? spamPosts : normal))
  })

  it('adds at most 10, best first, and nothing more from the second platform', async () => {
    expect(await attach()).toBe(10)
    expect(leads[0]).toBe('k14')
    expect(leads).not.toContain('k4')
    expect(await attach()).toBe(0)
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
    await service.attachPools({ id: 'u1' }, { ...profile, strict: true }, ['REDDIT'])
    // The lead query and the possible-spam query, no weaker top-up
    expect(db.socialRawPost.findMany).toHaveBeenCalledTimes(2)
    expect(db.socialRawPost.findMany.mock.calls[0][0].where).toMatchObject({ directRequest: true, spamReason: null })
    expect(db.socialRawPost.findMany.mock.calls[1][0].where).toMatchObject({ directRequest: true, spamReason: { not: null } })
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
    expect(db.socialRawPost.findMany).toHaveBeenCalledTimes(3)
    db.socialRawPost.findMany.mock.calls.forEach((c: any) => expect(c[0].where.directRequest).toBe(true))
  })

  it('adds one lead per person, now and in a later search', async () => {
    const same = [post(1, 70), post(2, 95), post(3, 80)].map((p) => ({ ...p, author: 'Sam', authorUrl: null }))
    db.socialRawPost.findMany.mockImplementation(async (args: any) => (isSpamQuery(args) ? [] : same))
    db.finderLead.findMany.mockImplementation(async () =>
      leads.map((k) => ({ dedupeKey: k, id: k, rawPost: { platform: 'REDDIT', author: 'Sam', authorUrl: null } })),
    )
    expect(await attach()).toBe(1)
    expect(leads).toEqual(['k2'])
    expect(await attach()).toBe(0)
  })

  it('matches whole words only', () => {
    expect(matchesTopic(['pmp'], ['best PMP course'])).toBe(true)
    expect(matchesTopic(['pmp'], ['pmpx course'])).toBe(false)
    expect(matchesTopic([''], ['pmp'])).toBe(false)
  })
})
