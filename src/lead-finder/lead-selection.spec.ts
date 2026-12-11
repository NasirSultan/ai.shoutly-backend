import { personKey, shareLeads, uniqueByPerson } from './lead-selection'

const posts = (platform: 'REDDIT' | 'FACEBOOK', n: number, relevance = 80) =>
  Array.from({ length: n }, (_, i) => ({ id: `${platform}${i}`, platform, intentScore: 70, poolLinks: [{ relevance: relevance - i }] }))
const count = (list: { platform: string }[]) => ({
  reddit: list.filter((p) => p.platform === 'REDDIT').length,
  facebook: list.filter((p) => p.platform === 'FACEBOOK').length,
})
const found = (reddit: number, facebook: number) => [
  { platform: 'REDDIT' as const, posts: posts('REDDIT', reddit) },
  { platform: 'FACEBOOK' as const, posts: posts('FACEBOOK', facebook, 60) },
]

describe('shareLeads', () => {
  it('gives each platform 5 of the 10', () => {
    expect(count(shareLeads(found(20, 20), [], 10, 2, true))).toEqual({ reddit: 5, facebook: 5 })
  })

  it('keeps places for a platform that is still searching', () => {
    expect(count(shareLeads(found(20, 0).slice(0, 1), [], 10, 2, false))).toEqual({ reddit: 5, facebook: 0 })
  })

  it('gives empty places to the other platform once both are done', () => {
    expect(count(shareLeads(found(20, 2), [], 10, 2, true))).toEqual({ reddit: 8, facebook: 2 })
    // Reddit already used its 5 while Facebook was searching
    expect(count(shareLeads(found(15, 2), Array(5).fill('REDDIT'), 10, 2, true))).toEqual({ reddit: 3, facebook: 2 })
  })

  it('never goes over the limit', () => {
    expect(shareLeads(found(20, 20), Array(10).fill('REDDIT'), 10, 2, true)).toHaveLength(0)
    expect(shareLeads(found(20, 20), Array(9).fill('REDDIT'), 10, 2, true)).toHaveLength(1)
  })

  it('gives everything to a single platform, and has no limit for admins', () => {
    expect(shareLeads(found(20, 0).slice(0, 1), [], 10, 1, true)).toHaveLength(10)
    expect(shareLeads(found(20, 20), [], Infinity, 2, true)).toHaveLength(40)
  })
})

describe('one lead per person', () => {
  const by = (author: string | null, authorUrl: string | null = null) => ({ platform: 'FACEBOOK' as const, author, authorUrl })

  it('keeps the first post of each person', () => {
    expect(uniqueByPerson([by('Sam'), by('sam '), by('Ann')])).toHaveLength(2)
  })

  it('tells apart people with the same name by their profile link', () => {
    expect(uniqueByPerson([by('Sam', 'https://fb.com/1'), by('Sam', 'https://fb.com/2')])).toHaveLength(2)
  })

  it('never merges anonymous or deleted posters', () => {
    expect(personKey(by('Anonymous participant', 'https://fb.com/x'))).toBeNull()
    expect(uniqueByPerson([by('Anonymous participant'), by('Anonymous participant'), by(null), by('[deleted]')])).toHaveLength(4)
  })
})
