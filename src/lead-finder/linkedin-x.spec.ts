import { LINKEDIN_ACTORS, LinkedinSource } from './sources/linkedin.source'
import { XSource, buildXQueries, normalizeXItem } from './sources/x.source'
import { buildQueryKey, phrasesForRun } from './query-key'
import { localSearchPlan } from './location'
import { enabledPlatforms } from './lead-finder.types'
import { buildPostsBlock } from './lead-classifier.service'
import { buildReplyMessage, tidyReply } from './lead-reply.service'
import { shareLeads } from './lead-selection'
import { contactsIn } from './spam'

// Shapes as the actors returned them on 15 Dec 2026 (names changed).
const datadoping = {
  activity_id: '7536762216092704768',
  author: { headline: 'HR Specialist | Operations', image_url: 'https://media.licdn.com/a', name: 'Sam Lee', profile_url: 'https://www.linkedin.com/in/sam-lee?miniProfileUrn=urn%3Ali' },
  image_url: null,
  post_url: 'https://www.linkedin.com/posts/sam-lee_activity-7536762216092704768-GKfF',
  posted_at: { timestamp: 1796904138587 },
  stats: { comments: 100, total_reactions: 300 },
  text: "I'm looking for a freelance web developer",
}
const harvest = {
  type: 'post',
  id: '7536762216092704768',
  linkedinUrl: datadoping.post_url,
  content: datadoping.text,
  author: { name: 'Sam Lee', info: 'HR Specialist | Operations', linkedinUrl: 'https://www.linkedin.com/in/sam-lee?other=1', avatar: { url: 'https://media.licdn.com/b' } },
  postedAt: { timestamp: 1796904138587 },
  postImages: [{ url: 'https://media.licdn.com/p' }],
  engagement: { likes: 300, comments: 100 },
}
const tweet = {
  id: '2132754710004154784',
  type: 'tweet',
  url: 'https://x.com/ngo/status/2132754710004154784',
  text: 'Looking for a web developer &amp; designer https://t.co/link1 https://t.co/media1',
  createdAt: 'Tue Dec 15 08:28:42 +0000 2026',
  isReply: false,
  isRetweet: false,
  likeCount: 4,
  replyCount: 3,
  author: { name: 'An NGO', userName: 'ngo', location: 'Lagos, Nigeria', profilePicture: 'https://pbs.twimg.com/a.jpg' },
  entities: { urls: [{ url: 'https://t.co/link1', expanded_url: 'https://ngo.org/call' }] },
  extendedEntities: { media: [{ type: 'photo', url: 'https://t.co/media1', media_url_https: 'https://pbs.twimg.com/media/p.jpg' }] },
}
const ok = (items: any[]) => ({ items, status: 'SUCCEEDED', statusMessage: 'done' })
const apify = (runActor: jest.Mock): any => ({ isMock: false, runActor, saveSample: jest.fn() })

describe('LinkedIn source', () => {
  it('reads both actors as the same post and the same person', () => {
    const a = LINKEDIN_ACTORS[0].normalize(datadoping)!
    const b = LINKEDIN_ACTORS[1].normalize(harvest)!
    expect(a).toMatchObject({
      platform: 'LINKEDIN', externalId: '7536762216092704768', source: 'HR Specialist | Operations', author: 'Sam Lee',
      authorUrl: 'https://www.linkedin.com/in/sam-lee', platformScore: 300, commentCount: 100, url: datadoping.post_url,
    })
    expect(a.postedAt?.getTime()).toBe(1796904138587)
    for (const k of ['externalId', 'authorUrl', 'body', 'url', 'postedAt', 'source'] as const) expect(b[k]).toEqual(a[k])
  })

  it('searches every phrase in one run', async () => {
    const run = jest.fn(async () => ok([datadoping]))
    expect(await new LinkedinSource(apify(run)).search(['a', 'b'], 10)).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(LINKEDIN_ACTORS[0].id, expect.objectContaining({ keywords: ['a', 'b'], max_posts: 10 }), 20)
  })

  it('uses the second actor when the first throws, fails or returns something unreadable', async () => {
    for (const first of [
      async () => { throw new Error('402') },
      async () => ({ items: [], status: 'FAILED', statusMessage: 'blocked' }),
      async () => ok([{ changed: true }]),
    ]) {
      const run = jest.fn().mockImplementationOnce(first as any).mockResolvedValueOnce(ok([harvest]))
      expect(await new LinkedinSource(apify(run)).search(['a'], 10)).toHaveLength(1)
    }
  })

  it('fails only when both actors failed; no posts is not a failure', async () => {
    const failed = jest.fn(async () => { throw new Error('402') })
    await expect(new LinkedinSource(apify(failed as any)).search(['a'], 10)).rejects.toThrow('All LinkedIn search actors failed')
    expect(await new LinkedinSource(apify(jest.fn(async () => ok([])))).search(['a'], 10)).toEqual([])
  })
})

describe('X source', () => {
  const end = ' -filter:replies within_time:7d'

  it('searches the exact wording and its usual variants', () => {
    expect(buildXQueries(['looking for a web developer', 'b2b "leads"'])).toEqual([`("looking for a web developer" OR "need a web developer" OR "b2b leads")${end}`])
    expect(buildXQueries(['can anyone recommend a cleaner'])).toEqual([`("looking for a cleaner" OR "need a cleaner" OR "recommend a cleaner")${end}`])
    expect(buildXQueries(['  ', '""'], 'Delhi')).toEqual([])
  })

  it('joins phrases into few, short enough searches, the place name last', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `looking for service number ${i}`)
    const queries = buildXQueries(eight, 'New Delhi')
    expect(queries).toHaveLength(3)
    expect(queries.map((q) => q.includes('"New Delhi"'))).toEqual([false, false, true])
    const long = buildXQueries(eight.map((p) => `${p} ${'x'.repeat(60)}`), 'New Delhi')
    expect(Math.max(...long.map((q) => q.length))).toBeLessThan(512)
    for (const p of eight) expect(queries.join()).toContain(`"${p}"`)
  })

  it('reads a post: real links kept, media links and entities removed', () => {
    expect(normalizeXItem(tweet)).toMatchObject({
      platform: 'X', externalId: tweet.id, body: 'Looking for a web developer & designer https://ngo.org/call',
      author: 'ngo', authorUrl: 'https://x.com/ngo', source: 'Lagos, Nigeria', imageUrl: 'https://pbs.twimg.com/media/p.jpg',
      postedAt: new Date('2026-12-15T08:28:42Z'), platformScore: 4, commentCount: 3,
    })
  })

  it('a photo does not count as a different contact on each copy', () => {
    const copy = normalizeXItem({ ...tweet, id: '2', text: tweet.text.replace('media1', 'media2') })!
    expect(contactsIn(copy.body)).toEqual(contactsIn(normalizeXItem(tweet)!.body))
  })

  it('skips replies, reposts, sensitive posts, link-only posts and actor notices', () => {
    for (const change of [{ isReply: true }, { isRetweet: true }, { possiblySensitive: true }, { text: 'https://t.co/media1' }, { type: 'mock_tweet' }]) {
      expect(normalizeXItem({ ...tweet, ...change })).toBeNull()
    }
  })

  it('runs everything in one run, and fails when the run failed', async () => {
    const run = jest.fn(async (..._: any[]) => ok([tweet]))
    expect(await new XSource(apify(run)).search(['need a', 'need b'], 'Kolkata', 10)).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][1]).toMatchObject({ maxItems: 20, queryType: 'Latest' })
    expect(run.mock.calls[0][2]).toBe(40)
    const failed = jest.fn(async () => ({ items: [], status: 'FAILED', statusMessage: 'limit' }))
    await expect(new XSource(apify(failed)).search(['a'], null, 20)).rejects.toThrow('X search failed')
  })
})

describe('LinkedIn and X in the search flow', () => {
  const place = { area: 'NEARBY', city: 'Kolkata', state: null, country: 'India', keywords: ['seo', 'ads', 'web'], localSubreddits: ['kolkata'] } as any

  it('gives every platform its own cache entry, also per place', () => {
    const keys = (['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X'] as const).flatMap((p) => [
      buildQueryKey(p, ['seo'], []),
      buildQueryKey(p, ['seo'], [], [], localSearchPlan(place)),
    ])
    expect(new Set(keys).size).toBe(8)
    expect(buildQueryKey('X', ['seo'], ['a'])).toBe(buildQueryKey('X', ['seo'], ['b']))
  })

  it('does not change the cache keys Reddit and Facebook already have', () => {
    const local = { subreddits: ['kolkata'], facebookQueries: ['seo kolkata'] }
    for (const p of ['REDDIT', 'FACEBOOK'] as const) {
      expect(buildQueryKey(p, ['seo'], [], [], { ...local, place: 'Kolkata' })).toBe(buildQueryKey(p, ['seo'], [], [], local))
    }
  })

  it('rotates through every phrase when only some fit in a run', () => {
    const profile = { facebookPhrases: ['a', 'b', 'c', 'd', 'e'], keywords: [] }
    const start = new Date('2026-12-12T03:30:00Z').getTime()
    const seen = [0, 1, 2].flatMap((n) => phrasesForRun(profile, 2, start + n * 12 * 3_600_000))
    expect(new Set(seen).size).toBe(5)
  })

  it('switches platforms off with LEAD_FINDER_PLATFORMS', () => {
    const before = process.env.LEAD_FINDER_PLATFORMS
    process.env.LEAD_FINDER_PLATFORMS = 'reddit, linkedin'
    expect(enabledPlatforms()).toEqual(['REDDIT', 'LINKEDIN'])
    process.env.LEAD_FINDER_PLATFORMS = ''
    expect(enabledPlatforms()).toEqual(['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X'])
    if (before === undefined) delete process.env.LEAD_FINDER_PLATFORMS
    else process.env.LEAD_FINDER_PLATFORMS = before
  })

  it('keeps a share of the 10 places for each of the four platforms', () => {
    const posts = (platform: any, n: number, relevance: number) => ({
      platform,
      posts: Array.from({ length: n }, () => ({ platform, intentScore: 80, poolLinks: [{ relevance }] })),
    })
    const found = [posts('REDDIT', 20, 95), posts('FACEBOOK', 20, 70), posts('LINKEDIN', 20, 80), posts('X', 20, 60)]
    const count = (p: string, list: any[]) => list.filter((x) => x.platform === p).length
    const picked = shareLeads(found, [], 10, 4, true)
    expect(picked).toHaveLength(10)
    expect(['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X'].map((p) => count(p, picked))).toEqual([4, 2, 2, 2])
    // The first platform to finish can't take the others' places.
    expect(shareLeads([found[0]], [], 10, 4, false)).toHaveLength(2)
  })

  it('tells the AI what the source is', () => {
    const block = (platform: any, source: string) => buildPostsBlock([{ platform, source, title: null, body: 'x', id: '1' }])
    expect(block('LINKEDIN', 'Recruiter')).toContain("Author's LinkedIn headline: Recruiter")
    expect(block('X', 'Lagos')).toContain("Author's profile location: Lagos")
    expect(block('REDDIT', 'seo')).toContain('Where: r/seo')
  })

  it('writes short replies without a website for X', () => {
    const c = { source: null, title: null, body: 'need seo', author: 'a', need: null, business: { name: 'B', website: 'https://b.com', summary: null, offers: ['seo'] } }
    expect(buildReplyMessage({ ...c, platform: 'X' })).not.toContain('b.com')
    expect(buildReplyMessage({ ...c, platform: 'LINKEDIN' })).toContain('b.com')
    expect(tidyReply('One sentence here. '.repeat(40), 280).length).toBeLessThanOrEqual(280)
  })
})
