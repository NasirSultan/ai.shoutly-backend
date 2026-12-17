import { MAX_SEARCH_CHARS, cleanSearch, searchWhere, searchWords } from './search'

describe('lead search', () => {
  it('tidies spaces; empty means no search', () => {
    expect(cleanSearch('  mvp   developer ')).toBe('mvp developer')
    expect(cleanSearch('   ')).toBeNull()
    expect(cleanSearch(undefined)).toBeNull()
    expect(searchWhere(null)).toBeNull()
  })

  it('cuts the text at the limit', () => {
    expect(cleanSearch('a'.repeat(150))!.length).toBe(MAX_SEARCH_CHARS)
  })

  it('splits into words, case ignored, without repeats', () => {
    expect(searchWords('MVP developer mvp')).toEqual(['mvp', 'developer'])
  })

  it('caps the number of words', () => {
    expect(searchWords(Array.from({ length: 15 }, (_, i) => `w${i}`).join(' '))).toHaveLength(10)
  })

  it('every word must match, each in any of the post fields, case ignored', () => {
    const where = searchWhere('mvp developer') as { AND: { rawPost: { OR: Record<string, unknown>[] } }[] }
    expect(where.AND).toHaveLength(2)
    const fields = where.AND[0].rawPost.OR.map((f) => Object.keys(f)[0])
    expect(fields).toEqual(['title', 'body', 'author', 'summary', 'need', 'source'])
    expect(where.AND[0].rawPost.OR[0]).toEqual({ title: { contains: 'mvp', mode: 'insensitive' } })
    expect(where.AND[1].rawPost.OR[1]).toEqual({ body: { contains: 'developer', mode: 'insensitive' } })
  })
})
