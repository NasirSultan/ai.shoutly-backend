import { currentDayStart, currentRunStart, nextRunAt } from './auto-search-schedule'
import { searchState } from './daily-search'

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
  const now = at('2026-12-08T05:00:00Z')
  const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString()
  beforeEach(() => delete process.env.LEAD_FINDER_UNLIMITED_SEARCHES)

  it('is available for the first search', () => {
    expect(searchState(null, null, false, now)).toMatchObject({ searchesLeftToday: 1, searchReason: 'first' })
  })

  it('is off after a manual or automatic search worked', () => {
    expect(searchState(hoursAgo(2), null, false, now).searchesLeftToday).toBe(0)
    expect(searchState(null, { at: hoursAgo(1), ok: true }, false, now).searchesLeftToday).toBe(0)
  })

  it('comes back when the automatic search failed, until a manual search works', () => {
    const failed = { at: hoursAgo(1), ok: false }
    expect(searchState(hoursAgo(10), failed, false, now)).toMatchObject({ searchesLeftToday: 1, searchReason: 'auto-failed' })
    expect(searchState(hoursAgo(0.5), failed, false, now).searchesLeftToday).toBe(0)
  })

  it('comes back when an automatic search was missed', () => {
    expect(searchState(null, { at: hoursAgo(15), ok: true }, false, now).searchesLeftToday).toBe(1)
  })

  it('has no limit for admins', () => {
    expect(searchState(hoursAgo(1), null, true, now).searchesLeftToday).toBeNull()
  })
})
