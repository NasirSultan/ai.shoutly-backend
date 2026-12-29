const db: any = {}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))

import { DEFAULT_SEARCH, buildRuns, findPosts, normalizeRedditItem, normalizeXItem, parseLabels, postLink, removeDuplicates } from './public-opinion.core'
import { PublicOpinionService, buildSearch, summarize } from './public-opinion.service'

const post = (id: string, text: string, context: string | null = null) => ({ id, platform: 'X' as const, text, context, postedAt: null, url: null })

describe('public opinion core', () => {
  it('reads labels and drops broken ones', () => {
    const reply = JSON.stringify({
      results: [
        { id: 'p1', relevant: true, view: 'negative', speaker: 'public', subject: 'Water' },
        { id: 'p2', relevant: false },
        { id: 'p3', relevant: true, view: 'angry', speaker: 'public' },
        { id: 'p9', relevant: false },
      ],
    })
    const labels = parseLabels(reply, 3)
    expect(labels.get(0)).toEqual({ view: 'negative', speaker: 'public', subject: 'water' })
    expect(labels.get(1)).toBe('not_relevant')
    expect(labels.has(2)).toBe(false)
    expect(labels.size).toBe(2)
  })

  it('keeps one copy of the same wording, but short replies under different posts', () => {
    const posts = [post('1', 'Great work https://a.b'), post('2', 'great   work'), post('3', 'Agreed', 'A'), post('4', 'Agreed', 'B')]
    expect(removeDuplicates(posts).map((p) => p.id)).toEqual(['1', '3', '4'])
  })

  it('keeps only X and Reddit links', () => {
    expect(normalizeXItem({ id: '9', text: 'hi', url: 'https://x.com/i/web/status/9' })?.url).toBe('https://x.com/i/web/status/9')
    expect(normalizeXItem({ id: '9', text: 'hi' })?.url).toBe('https://x.com/i/web/status/9')
    expect(normalizeRedditItem({ id: 'a', dataType: 'post', title: 'T', postUrl: 'https://www.reddit.com/r/x/comments/a/t/' })?.url).toBe('https://www.reddit.com/r/x/comments/a/t/')
    expect(normalizeRedditItem({ id: 'b', dataType: 'comment', body: 'c', url: 'https://www.reddit.com/r/x/comments/a/t/b/' })?.url).toBe('https://www.reddit.com/r/x/comments/a/t/b/')
    expect(postLink('https://evil.com/x.com')).toBeNull()
    expect(postLink('http://x.com/a')).toBeNull()
    expect(postLink('javascript:alert(1)')).toBeNull()
    expect(postLink('https://www.facebook.com/groups/1/posts/2')).toBe('https://www.facebook.com/groups/1/posts/2')
    expect(postLink('https://in.linkedin.com/posts/a')).toBe('https://in.linkedin.com/posts/a')
    expect(postLink('https://facebook.com.evil.com/a')).toBeNull()
  })

  it('builds one X run per query and one Reddit run, from the right date', () => {
    const runs = buildRuns({ ...DEFAULT_SEARCH, xQueries: ['a', 'b'], redditTerms: ['c'], facebookTerms: [], linkedinTerms: [] }, new Date('2026-12-29T00:00:00Z'))
    expect(runs).toHaveLength(3)
    expect(runs[0].input.query).toBe('a -filter:retweets since:2026-12-22')
    expect(runs[2].input).toMatchObject({ searchTerms: ['c'], postedAfter: '2026-12-22' })
  })

  describe('Facebook and LinkedIn', () => {
    const now = new Date('2026-12-29T00:00:00Z')
    const none = { xQueries: [], redditTerms: [], facebookTerms: [], linkedinTerms: [] }
    const quiet = () => undefined
    const fbItem = { postId: '1', postText: 'Good roads now', url: 'https://www.facebook.com/1', author: { name: 'Someone' }, timestamp: Date.parse('2026-12-28T10:00:00Z') }
    const liItem = { id: '9', content: 'Jobs are coming', linkedinUrl: 'https://linkedin.com/9', author: { name: 'Someone', info: 'CEO' }, postedAt: { timestamp: Date.parse('2026-12-28T10:00:00Z') } }
    /** An Apify client that answers each actor with items, a status message, or an error */
    const fakeApify = (answers: Record<string, { items?: any[]; statusMessage?: string } | Error>) => {
      const calls: string[] = []
      const client: any = {
        actor: (id: string) => ({
          call: async () => {
            calls.push(id)
            const a = answers[id]
            if (a instanceof Error) throw a
            return { status: 'SUCCEEDED', statusMessage: a?.statusMessage, defaultDatasetId: id }
          },
        }),
        dataset: (id: string) => ({ listItems: async () => ({ items: (answers[id] as any)?.items ?? [] }) }),
      }
      return { client, calls }
    }

    it('one Facebook run per term, one LinkedIn run for all, each with a fallback and the right period', () => {
      const search = { ...DEFAULT_SEARCH, ...none, facebookTerms: ['a', 'b'], linkedinTerms: ['c', 'd'] }
      const runs = buildRuns(search, now)
      expect(runs.map((r) => r.platform)).toEqual(['FACEBOOK', 'FACEBOOK', 'LINKEDIN'])
      expect(runs[0].input).toMatchObject({ query: 'a', startDate: '2026-12-22' })
      expect(runs[0].fallback!.input).toMatchObject({ query: 'a', start_date: '2026-12-22' })
      expect(runs[2].input).toMatchObject({ keywords: ['c', 'd'], date_filter: 'past-week' })
      const month = buildRuns({ ...search, days: 20 }, now)[2]
      expect(month.input).toMatchObject({ date_filter: 'past-month' })
      expect(month.fallback!.input).toMatchObject({ postedLimit: 'month' })
    })

    it('keeps the text and link, but no author', async () => {
      const { client, calls } = fakeApify({ 'scraper_one/facebook-posts-search': { items: [fbItem] } })
      const res = await findPosts(client, buildRuns({ ...DEFAULT_SEARCH, ...none, facebookTerms: ['a'] }, now), quiet, quiet)
      expect(res).toEqual({ failedSearches: 0, found: [{ id: 'facebook:1', platform: 'FACEBOOK', text: 'Good roads now', context: null, postedAt: '2026-12-28T10:00:00.000Z', url: 'https://www.facebook.com/1' }] })
      expect(calls).toHaveLength(1)
    })

    it('uses the second actor when the first is over its limit or its output changed', async () => {
      const { client } = fakeApify({
        'scraper_one/facebook-posts-search': { statusMessage: 'Rate limit exceeded' },
        'scrapeforge/facebook-search-posts': { items: [{ post_id: '2', message: 'Bad roads', timestamp: Date.parse('2026-12-28T10:00:00Z') / 1000 }] },
        'datadoping/linkedin-posts-search-scraper': { items: [{ changed: true }] },
        'harvestapi/linkedin-post-search': { items: [liItem] },
      })
      const res = await findPosts(client, buildRuns({ ...DEFAULT_SEARCH, ...none, facebookTerms: ['a'], linkedinTerms: ['a'] }, now), quiet, quiet)
      expect(res.found.map((p) => p.id)).toEqual(['facebook:2', 'linkedin:9'])
      expect(res.failedSearches).toBe(0)
    })

    it('drops posts from before the period', async () => {
      const { client } = fakeApify({ 'scraper_one/facebook-posts-search': { items: [fbItem, { ...fbItem, postId: '3', timestamp: Date.parse('2026-11-01T00:00:00Z') }] } })
      const res = await findPosts(client, buildRuns({ ...DEFAULT_SEARCH, ...none, facebookTerms: ['a'] }, now), quiet, quiet)
      expect(res.found.map((p) => p.id)).toEqual(['facebook:1'])
    })

    it('counts a platform as failed only when all its actors fail, and keeps the others', async () => {
      const { client } = fakeApify({
        'scraper_one/facebook-posts-search': new Error('down'),
        'scrapeforge/facebook-search-posts': new Error('down'),
        'datadoping/linkedin-posts-search-scraper': new Error('down'),
        'harvestapi/linkedin-post-search': { items: [liItem] },
      })
      const res = await findPosts(client, buildRuns({ ...DEFAULT_SEARCH, ...none, facebookTerms: ['a'], linkedinTerms: ['a'] }, now), quiet, quiet)
      expect(res.failedSearches).toBe(1)
      expect(res.found.map((p) => p.platform)).toEqual(['LINKEDIN'])
    })
  })
})

describe('public opinion search API', () => {
  it('uses the default search, or a new topic with its own queries', () => {
    expect(buildSearch({}).topic).toContain('Karnataka')
    expect(buildSearch({ days: 3 }).days).toBe(3)
    expect(buildSearch({ topic: 'BJP in Gujarat', redditTerms: [' BJP Gujarat '] })).toMatchObject({ topic: 'BJP in Gujarat', xQueries: [], redditTerms: ['BJP Gujarat'] })
    expect(() => buildSearch({ topic: 'BJP in Gujarat' })).toThrow('needs X queries, or Reddit, Facebook or LinkedIn terms')
    expect(buildSearch({ topic: 'T', linkedinTerms: ['a'] })).toMatchObject({ linkedinTerms: ['a'], facebookTerms: [], xQueries: [] })
    expect(() => buildSearch({ facebookTerms: ['a'] })).toThrow('Give a topic')
    expect(() => buildSearch({ xQueries: ['a'] })).toThrow('Give a topic')
  })

  it('adds up views by platform, speaker and subject', () => {
    const s = summarize([
      { view: 'negative', platform: 'X', speaker: 'public', subject: 'water', count: 2 },
      { view: 'positive', platform: 'REDDIT', speaker: 'news', subject: 'roads', count: 1 },
      { view: 'negative', platform: 'REDDIT', speaker: 'public', subject: 'roads', count: 2 },
    ])
    expect(s.total).toBe(5)
    expect(s.totals).toEqual({ negative: 4, neutral: 0, positive: 1 })
    expect(s.byPlatform.REDDIT).toEqual({ negative: 2, neutral: 0, positive: 1 })
    expect(s.topSubjects[0]).toEqual({ subject: 'roads', negative: 2, neutral: 0, positive: 1, total: 3 })
  })

  describe('start and run', () => {
    let service: PublicOpinionService
    beforeEach(() => {
      process.env.APIFY_TOKEN = 'a'
      process.env.DEEPSEEK_API_KEY = 'd'
      service = new PublicOpinionService()
      db.publicOpinionSearch = {
        updateMany: jest.fn(async () => ({ count: 0 })),
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 's1', status: 'RUNNING', error: null, counts: null, createdAt: new Date(), finishedAt: null, ...data })),
        update: jest.fn(async () => ({})),
      }
      db.publicOpinionPost = { createMany: jest.fn(async () => ({})) }
      db.$transaction = jest.fn(async (ops: any[]) => Promise.all(ops))
    })

    it('starts in the background and returns the running search', async () => {
      const run = jest.spyOn(service, 'run').mockResolvedValue()
      const res = await service.start('admin', {})
      expect(res).toMatchObject({ id: 's1', status: 'RUNNING', totals: { negative: 0, neutral: 0, positive: 0 } })
      expect(run).toHaveBeenCalledWith('s1', expect.objectContaining({ topic: expect.stringContaining('Karnataka') }), expect.anything())
    })

    it('one search at a time', async () => {
      db.publicOpinionSearch.findFirst.mockResolvedValue({ id: 'busy' })
      await expect(service.start('admin', {})).rejects.toThrow('already running')
    })

    it('refuses when Apify or DeepSeek is not set up', async () => {
      delete process.env.DEEPSEEK_API_KEY
      await expect(service.start('admin', {})).rejects.toThrow('not set up')
    })

    it('saves labelled posts (no author, no link) and marks the search done', async () => {
      const apify: any = {
        actor: () => ({ call: async () => ({ status: 'SUCCEEDED', defaultDatasetId: 'd' }) }),
        dataset: () => ({ listItems: async () => ({ items: [{ id: '1', text: 'The government failed on water', createdUtc: 1766966400, author: { userName: 'someone' } }] }) }),
      }
      const ai: any = {
        chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ results: [{ id: 'p1', relevant: true, view: 'negative', speaker: 'public', subject: 'water' }] }) } }] }) } },
      }
      await service.run('s1', { ...buildSearch({ topic: 'T', xQueries: ['q'] }) }, { apify, ai })
      const saved = db.publicOpinionPost.createMany.mock.calls[0][0].data
      expect(saved).toEqual([{ searchId: 's1', platform: 'X', view: 'negative', speaker: 'public', subject: 'water', postedAt: expect.any(Date), url: 'https://x.com/i/web/status/1', text: 'The government failed on water', context: null }])
      expect(db.publicOpinionSearch.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'DONE', counts: expect.objectContaining({ found: 1, used: 1 }) }) }))
    })

    it('marks the search failed when every Apify run fails', async () => {
      const apify: any = { actor: () => ({ call: async () => { throw new Error('Apify down') } }) }
      await service.run('s1', buildSearch({}), { apify, ai: {} as any })
      expect(db.publicOpinionSearch.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED', error: 'Every search failed' }) }))
      expect(db.publicOpinionPost.createMany).not.toHaveBeenCalled()
    })
  })
})
