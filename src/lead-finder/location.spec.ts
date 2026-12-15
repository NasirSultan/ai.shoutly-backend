import { buildQueryKey } from './query-key'
import { parseClassifierReply } from './lead-classifier.service'
import { localSearchPlan, matchLocation, matchesForFilter, normalizePlace, readPlaceNames } from './location'
import { parsePlaceSuggestions, rankLocalSubreddits, subredditsForArea } from '../search-profiles/search-profiles.service'

// A web design agency in Kolkata, West Bengal (the client example).
const kolkata = readPlaceNames({
  nearby: ['kolkata', 'calcutta', 'salt lake', 'new town', 'howrah', 'gariahat'],
  state: ['west bengal', 'wb', 'bengal'],
  country: ['india', 'bharat'],
})
const place = (placeCity: string | null, placeState: string | null, placeCountry: string | null) => ({
  placeCity,
  placeState,
  placeCountry,
})

describe('location matching (Kolkata example)', () => {
  it('puts Kolkata, its old name and nearby towns in NEARBY', () => {
    expect(matchLocation(place('Kolkata', 'West Bengal', 'India'), kolkata)).toBe('NEARBY')
    expect(matchLocation(place('Calcutta', null, null), kolkata)).toBe('NEARBY')
    expect(matchLocation(place('Howrah', 'West Bengal', 'India'), kolkata)).toBe('NEARBY')
    expect(matchLocation(place('Salt Lake', null, 'India'), kolkata)).toBe('NEARBY')
  })

  it('puts the rest of West Bengal in STATE and the rest of India in COUNTRY', () => {
    expect(matchLocation(place('Siliguri', 'West Bengal', 'India'), kolkata)).toBe('STATE')
    expect(matchLocation(place(null, 'West Bengal', null), kolkata)).toBe('STATE')
    expect(matchLocation(place('Bangalore', 'Karnataka', 'India'), kolkata)).toBe('COUNTRY')
  })

  it('marks other countries OUTSIDE and posts with no clue UNKNOWN', () => {
    expect(matchLocation(place('Austin', 'Texas', 'United States'), kolkata)).toBe('OUTSIDE')
    expect(matchLocation(place('Chicago', null, null), kolkata)).toBe('OUTSIDE')
    expect(matchLocation(place(null, null, null), kolkata)).toBe('UNKNOWN')
  })

  it('leaves everything UNKNOWN when the business has no location', () => {
    expect(matchLocation(place('Kolkata', 'West Bengal', 'India'), null)).toBe('UNKNOWN')
  })

  it('filters closest-first', () => {
    expect(matchesForFilter('nearby')).toEqual(['NEARBY'])
    expect(matchesForFilter('state')).toEqual(['NEARBY', 'STATE'])
    expect(matchesForFilter('country')).toEqual(['NEARBY', 'STATE', 'COUNTRY'])
    expect(matchesForFilter('unknown')).toEqual(['UNKNOWN'])
    expect(matchesForFilter('all')).toBeNull()
  })

  it('normalizes place names', () => {
    expect(normalizePlace('  Salt-Lake,  ')).toBe('salt lake')
    expect(normalizePlace('São Paulo')).toBe('sao paulo')
  })
})

describe('local search plan', () => {
  const profile = {
    area: 'NEARBY' as const,
    city: 'Kolkata',
    state: 'West Bengal',
    country: 'India',
    keywords: ['need a website built', 'hiring web developer', 'web development'],
    localSubreddits: ['kolkata', 'westbengal'],
  }

  it('searches local subreddits and place-name phrases for a local business', () => {
    expect(localSearchPlan(profile)).toEqual({
      subreddits: ['kolkata', 'westbengal'],
      facebookQueries: ['need a website built kolkata', 'hiring web developer kolkata'],
      place: 'Kolkata',
    })
    expect(localSearchPlan({ ...profile, area: 'STATE' }).facebookQueries[0]).toBe('need a website built west bengal')
  })

  it('adds nothing for a worldwide business', () => {
    expect(localSearchPlan({ ...profile, area: 'WORLDWIDE' })).toEqual({ subreddits: [], facebookQueries: [], place: null })
  })

  it('gives a local search its own cache key, shared by users in the same place', () => {
    const plain = buildQueryKey('REDDIT', ['web development'], [])
    const local = buildQueryKey('REDDIT', ['web development'], [], undefined, { subreddits: ['kolkata'], facebookQueries: [] })
    const same = buildQueryKey('REDDIT', ['web development'], [], undefined, { subreddits: ['Kolkata'], facebookQueries: [] })
    expect(local).not.toBe(plain)
    expect(local).toBe(same)
    // No local search: the key is exactly what it was before this feature.
    expect(buildQueryKey('REDDIT', ['web development'], [], undefined, { subreddits: [], facebookQueries: [], place: null })).toBe(plain)
  })
})

describe('place suggestions', () => {
  const ai = {
    city: 'Kolkata',
    state: 'West Bengal',
    country: 'India',
    nearbyNames: ['kolkata', 'Calcutta', 'Salt Lake', 'howrah'],
    stateNames: ['west bengal', 'WB'],
    countryNames: ['india'],
    citySubreddits: ['kolkata', 'not a valid name'],
    stateSubreddits: ['westbengal'],
    countrySubreddits: ['india', 'IndiaBusiness'],
  }

  it('keeps standard names, the typed spelling and only valid subreddits', () => {
    const p = parsePlaceSuggestions(ai, { country: 'India', state: null, city: 'calcutta' })
    expect(p.city).toBe('Kolkata')
    expect(p.names.nearby).toEqual(expect.arrayContaining(['kolkata', 'calcutta', 'salt lake', 'howrah']))
    expect(p.names.state).toEqual(['west bengal', 'wb'])
    expect(p.citySubreddits).toEqual(['kolkata'])
  })

  it('picks subreddits by area, closest first', () => {
    const p = parsePlaceSuggestions(ai, { country: 'India', state: 'West Bengal', city: 'Kolkata' })
    expect(subredditsForArea('NEARBY', p)).toEqual(['kolkata', 'westbengal'])
    expect(subredditsForArea('STATE', p)).toEqual(['westbengal', 'kolkata'])
    expect(subredditsForArea('COUNTRY', p)).toEqual(['india', 'indiabusiness'])
    expect(subredditsForArea('WORLDWIDE', p)).toEqual([])
  })

  it('orders local subreddits by real member counts and drops ones Reddit does not confirm', () => {
    // Real Reddit search result for "kolkata" (Dec 2026)
    const found = [
      { name: 'kolkata', subscribers: 488474 },
      { name: 'kolkatacity', subscribers: 25344 },
      { name: 'kolkatalife', subscribers: 16803 },
      { name: 'twentieskolkata', subscribers: 4335 },
      { name: 'tinykolkata', subscribers: 120 },
    ]
    // The AI guessed r/calcutta first; Reddit doesn't list it, so it goes.
    expect(rankLocalSubreddits(['calcutta', 'kolkata', 'kolkata_india'], found, 'Kolkata')).toEqual([
      'kolkata',
      'kolkatacity',
      'kolkatalife',
    ])
    // No search results (mock mode / Apify down): keep the AI's list.
    expect(rankLocalSubreddits(['kolkata'], [], 'Kolkata')).toEqual(['kolkata'])
  })

  it('falls back to the typed location when the AI gives nothing', () => {
    const p = parsePlaceSuggestions(null, { country: 'India', state: 'West Bengal', city: 'Kolkata' })
    expect(p.names).toEqual({ nearby: ['kolkata'], state: ['west bengal'], country: ['india'] })
    expect(subredditsForArea('NEARBY', p)).toEqual([])
  })
})

describe('classifier place fields', () => {
  it('reads the place and drops "unknown" style answers', () => {
    const out = parseClassifierReply(
      JSON.stringify({
        results: [
          { id: 'p1', classification: 'genuine_lead', intentScore: 80, relevance: 80, sentiment: 'neutral', city: 'Kolkata', state: 'West Bengal', country: 'India' },
          { id: 'p2', classification: 'genuine_lead', intentScore: 70, relevance: 70, sentiment: 'neutral', city: 'unknown', state: null, country: 'Online' },
        ],
      }),
      2,
    )!
    expect(out.get(0)).toMatchObject({ placeCity: 'Kolkata', placeState: 'West Bengal', placeCountry: 'India' })
    expect(out.get(1)).toMatchObject({ placeCity: null, placeState: null, placeCountry: null })
  })
})
