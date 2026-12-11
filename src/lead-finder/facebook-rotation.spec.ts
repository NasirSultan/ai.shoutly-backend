import { buildQueryKey, facebookSearchTerms } from './query-key'
import { buyerPhrasesFor } from '../search-profiles/search-profiles.service'

const phrases = ['need social media manager', 'need local seo', 'need google business profile', 'need a web developer', 'need seo services', 'need google ads help', 'need meta ads help']
const profile = { facebookPhrases: phrases, keywords: ['old a', 'old b'] }
const at = (iso: string) => new Date(iso).getTime()

describe('Facebook phrase rotation', () => {
  it('searches 4 at 9 AM IST and the rest at 9 PM IST', () => {
    const morning = facebookSearchTerms(profile, 4, at('2026-12-12T03:30:00Z'))
    const evening = facebookSearchTerms(profile, 4, at('2026-12-12T15:30:00Z'))
    expect([...morning, ...evening].sort()).toEqual([...phrases].sort())
    expect(morning).toHaveLength(4)
    expect(evening).toHaveLength(3)
  })

  it('keeps the same phrases (and cache key) within one run window', () => {
    const a = facebookSearchTerms(profile, 4, at('2026-12-12T03:31:00Z'))
    const b = facebookSearchTerms(profile, 4, at('2026-12-12T14:00:00Z'))
    expect(a).toEqual(b)
    expect(buildQueryKey('FACEBOOK', a, [])).toBe(buildQueryKey('FACEBOOK', b, []))
  })

  it('searches everything when there are few phrases, and falls back to keywords', () => {
    expect(facebookSearchTerms({ facebookPhrases: phrases.slice(0, 3), keywords: [] }, 4)).toHaveLength(3)
    expect(facebookSearchTerms({ facebookPhrases: [], keywords: ['a', 'b'] }, 4)).toEqual(['a', 'b'])
  })
})

describe('buyer phrase per keyword', () => {
  it('uses the AI phrase, or asks for a recommendation when it is missing or odd', () => {
    expect(
      buyerPhrasesFor(['Web Developer', 'local seo', 'meta ads', 'looking for pmp training'], ['i need help with my website', 'x', 42]),
    ).toEqual([
      'i need help with my website',
      'can anyone recommend local seo',
      'can anyone recommend meta ads',
      'looking for pmp training',
    ])
  })
})
