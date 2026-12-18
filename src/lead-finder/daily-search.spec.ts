import { currentDayStart, currentRunStart, nextRunAt } from './auto-search-schedule'
import { SearchHistory, searchState } from './daily-search'

const at = (iso: string) => new Date(iso).getTime()

describe('automatic search times', () => {
  it('runs at 9 AM and 9 PM IST (03:30 and 15:30 UTC)', () => {
    expect(nextRunAt(at('2026-12-08T00:00:00Z')).toISOString()).toBe('2026-12-08T03:30:00.000Z')
    expect(nextRunAt(at('2026-12-08T03:30:00Z')).toISOString()).toBe('2026-12-08T15:30:00.000Z')
    expect(nextRunAt(at('2026-12-08T20:00:00Z')).toISOString()).toBe('2026-12-09T03:30:00.000Z')
  })

  it('knows the current run', () => {
    expect(currentRunStart(at('2026-12-08T10:00:00Z')).toISOString()).toBe('2026-12-08T03:30:00.000Z')
    expect(currentRunStart(at('2026-12-08T16:00:00Z')).toISOString()).toBe('2026-12-08T15:30:00.000Z')
    // 2 AM UTC is 7:30 AM IST: still last night's 9 PM run
    expect(currentRunStart(at('2026-12-08T02:00:00Z')).toISOString()).toBe('2026-12-07T15:30:00.000Z')
  })

  it('counts the 10-lead limit from 9 AM IST, so both runs share it', () => {
    const day = '2026-12-08T03:30:00.000Z'
    expect(currentDayStart(at('2026-12-08T03:30:00Z')).toISOString()).toBe(day) // 9 AM run
    expect(currentDayStart(at('2026-12-08T15:30:00Z')).toISOString()).toBe(day) // 9 PM run
    expect(currentDayStart(at('2026-12-08T19:00:00Z')).toISOString()).toBe(day) // after midnight IST
    expect(currentDayStart(at('2026-12-09T03:29:59Z')).toISOString()).toBe(day)
    expect(currentDayStart(at('2026-12-09T03:30:00Z')).toISOString()).toBe('2026-12-09T03:30:00.000Z')
  })
})

describe('"Get leads" availability', () => {
  const now = at('2026-12-08T12:00:00Z') // 5:30 PM IST
  const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString()
  const state = (over: Partial<SearchHistory> = {}) =>
    searchState({ searches: [], lastManual: null, auto: null, leadsLeft: 10, ...over }, now)
  const tomorrow = '2026-12-09T03:30:00.000Z' // 9 AM IST

  it('has no limit for admins', () => {
    expect(state({ searches: [hoursAgo(2), hoursAgo(1)], lastManual: hoursAgo(1), leadsLeft: Infinity })).toMatchObject({
      searchesLeftToday: null, searchBlockedBy: null, nextSearchAt: null,
    })
  })

  it('starts with 2 searches, and shows no automatic one while it is paused', () => {
    expect(state()).toMatchObject({ searchesLeftToday: 2, searchReason: 'first', nextSearchAt: null, nextAutoSearchAt: null })
  })

  it('waits 6 hours between the two', () => {
    expect(state({ searches: [hoursAgo(5)], lastManual: hoursAgo(5) })).toMatchObject({
      searchesLeftToday: 0, searchBlockedBy: 'gap', nextSearchAt: '2026-12-08T13:00:00.000Z',
    })
    expect(state({ searches: [hoursAgo(7)], lastManual: hoursAgo(7) })).toMatchObject({ searchesLeftToday: 1, searchBlockedBy: null, searchReason: null })
  })

  it('stops after 2 searches or 10 leads until 9 AM IST', () => {
    expect(state({ searches: [hoursAgo(8), hoursAgo(1)] })).toMatchObject({ searchesLeftToday: 0, searchBlockedBy: 'searches', nextSearchAt: tomorrow })
    expect(state({ searches: [hoursAgo(8)], leadsLeft: 0 })).toMatchObject({ searchesLeftToday: 0, searchBlockedBy: 'leads', nextSearchAt: tomorrow })
  })

  it('does not count searches from before 9 AM IST', () => {
    expect(state({ searches: [hoursAgo(20), hoursAgo(9)] }).searchesLeftToday).toBe(2)
  })
})
