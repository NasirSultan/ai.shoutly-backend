import { buildSearchState, percent, weekStartUtc } from './dashboard-leads.service'

describe('dashboard leads', () => {
  const now = new Date('2026-12-04T10:00:00Z')

  it('starts the week on Monday, including on Sundays', () => {
    expect(weekStartUtc(now).toISOString()).toBe('2026-11-30T00:00:00.000Z')
    expect(weekStartUtc(new Date('2026-12-06T23:59:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z')
    expect(weekStartUtc(new Date('2026-12-07T00:00:00Z')).toISOString()).toBe('2026-12-07T00:00:00.000Z')
  })

  it('returns null instead of dividing by zero', () => {
    expect(percent(3, 0)).toBeNull()
    expect(percent(6, 20)).toBe(30)
    expect(percent(-3, 6)).toBe(-50)
  })

  it('locks search when used up, on a free plan, or without a profile', () => {
    const left = { lastSearchedAt: null, searchesLeftToday: 1 }
    const used = { lastSearchedAt: now.toISOString(), searchesLeftToday: 0 }
    const admin = { lastSearchedAt: now.toISOString(), searchesLeftToday: null }
    expect(buildSearchState(true, 'p', left, now)).toMatchObject({ canSearch: true, nextSearchAt: null })
    expect(buildSearchState(true, 'p', used, now)).toMatchObject({
      canSearch: false,
      nextSearchAt: '2026-12-05T00:00:00.000Z',
    })
    expect(buildSearchState(false, 'p', left, now).canSearch).toBe(false)
    expect(buildSearchState(true, null, left, now).canSearch).toBe(false)
    expect(buildSearchState(true, 'p', admin, now)).toMatchObject({ canSearch: true, nextSearchAt: null })
  })
})
