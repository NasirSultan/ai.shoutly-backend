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

  it('locks search when none is left now, on a free plan, or without a profile', () => {
    const next = '2026-12-04T15:30:00.000Z'
    const base = { lastAutoSearchAt: null, nextAutoSearchAt: null, searchReason: null, searchBlockedBy: null, nextSearchAt: null }
    const first = { ...base, lastSearchedAt: null, searchesLeftToday: 2, searchReason: 'first' as const }
    const blocked = { ...base, lastSearchedAt: now.toISOString(), searchesLeftToday: 0, searchBlockedBy: 'gap' as const, nextSearchAt: next }
    expect(buildSearchState(true, 'p', first)).toMatchObject({ canSearch: true, nextSearchAt: null })
    expect(buildSearchState(true, 'p', blocked)).toMatchObject({ canSearch: false, nextSearchAt: next })
    expect(buildSearchState(false, 'p', blocked)).toMatchObject({ canSearch: false, nextSearchAt: null })
    expect(buildSearchState(true, null, first).canSearch).toBe(false)
    expect(buildSearchState(true, 'p', { ...blocked, searchesLeftToday: null }).canSearch).toBe(true)
  })
})
