const db: any = {}
jest.mock('../lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k: string) => db[k] }) }))

import { buildRuns, normalizeRedditItem, normalizeXItem, parseLabels, postLink, removeDuplicates } from './public-opinion.core'
import { PublicOpinionService, buildSearch, summarize } from './public-opinion.service'

const post = (id: string, text: string, context: string | null = null) => ({ id, platform: 'X' as const, text, context, postedAt: null, url: null })

describe('public opinion core', () => {
  it('reads labels and drops broken ones', () => {
    const reply = JSON.stringify({
      results: [
        { id: 'p1', relevant: true, view: 'negative', speaker: 'public', subject: 'Water', summary: 'Says water is short.' },
        { id: 'p2', relevant: false },
        { id: 'p3', relevant: true, view: 'angry', speaker: 'public', summary: 'x' },
        { id: 'p9', relevant: false },
      ],
    })
    const labels = parseLabels(reply, 3)
    expect(labels.get(0)).toEqual({ view: 'negative', speaker: 'public', subject: 'water', summary: 'Says water is short.' })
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
  })

  it('builds one X run per query and one Reddit run, from the right date', () => {
    const runs = buildRuns({ topic: 't', days: 7, xQueries: ['a', 'b'], xPostsPerQuery: 50, redditTerms: ['c'], redditPerTerm: 8 }, new Date('2026-12-29T00:00:00Z'))
    expect(runs).toHaveLength(3)
    expect(runs[0].input.query).toBe('a -filter:retweets since:2026-12-22')
    expect(runs[2].input).toMatchObject({ searchTerms: ['c'], postedAfter: '2026-12-22' })
  })
})

describe('public opinion search API', () => {
  it('uses the default search, or a new topic with its own queries', () => {
    expect(buildSearch({}).topic).toContain('Karnataka')
    expect(buildSearch({ days: 3 }).days).toBe(3)
    expect(buildSearch({ topic: 'BJP in Gujarat', redditTerms: [' BJP Gujarat '] })).toMatchObject({ topic: 'BJP in Gujarat', xQueries: [], redditTerms: ['BJP Gujarat'] })
    expect(() => buildSearch({ topic: 'BJP in Gujarat' })).toThrow('needs X queries or Reddit terms')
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
        chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ results: [{ id: 'p1', relevant: true, view: 'negative', speaker: 'public', subject: 'water', summary: 'Criticises water supply.' }] }) } }] }) } },
      }
      await service.run('s1', { ...buildSearch({ topic: 'T', xQueries: ['q'] }) }, { apify, ai })
      const saved = db.publicOpinionPost.createMany.mock.calls[0][0].data
      expect(saved).toEqual([{ searchId: 's1', platform: 'X', view: 'negative', speaker: 'public', subject: 'water', summary: 'Criticises water supply.', postedAt: expect.any(Date), url: 'https://x.com/i/web/status/1', text: 'The government failed on water', context: null }])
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
