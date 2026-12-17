import { BadRequestException } from '@nestjs/common'
import { customRange, dateRanges, inRange, selectedDateFilter, selectedDateRange } from './date-filter'
import { dropdownCounts } from './pagination'

// 17 Dec 2026, 10:00 IST = 04:30 UTC
const NOW = Date.UTC(2026, 11, 17, 4, 30)
const ist = (y: number, m: number, d: number, h = 0, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min) - 330 * 60_000)

describe('date ranges (IST)', () => {
  const r = dateRanges(NOW)

  it('today and yesterday run midnight to midnight IST', () => {
    expect(r.today).toEqual({ gte: ist(2026, 12, 17), lt: ist(2026, 12, 18) })
    expect(r.yesterday).toEqual({ gte: ist(2026, 12, 16), lt: ist(2026, 12, 17) })
  })

  it('a lead found at 00:10 IST is today, not yesterday (UTC would say yesterday)', () => {
    const at = ist(2026, 12, 17, 0, 10)
    expect(inRange(at, r.today)).toBe(true)
    expect(inRange(at, r.yesterday)).toBe(false)
  })

  it('last 7 / 30 days include today', () => {
    expect(r.last7).toEqual({ gte: ist(2026, 12, 11), lt: ist(2026, 12, 18) })
    expect(r.last30).toEqual({ gte: ist(2026, 11, 18), lt: ist(2026, 12, 18) })
  })

  it('this month and last month', () => {
    expect(r.thisMonth).toEqual({ gte: ist(2026, 12, 1), lt: ist(2027, 1, 1) })
    expect(r.lastMonth).toEqual({ gte: ist(2026, 11, 1), lt: ist(2026, 12, 1) })
  })

  it('last month across a year change', () => {
    const jan = dateRanges(Date.UTC(2027, 0, 5, 6))
    expect(jan.lastMonth).toEqual({ gte: ist(2026, 12, 1), lt: ist(2027, 1, 1) })
  })

  it('custom is null without dates', () => {
    expect(r.custom).toBeNull()
  })
})

describe('custom range', () => {
  it('includes both days', () => {
    expect(customRange('2026-12-01', '2026-12-14')).toEqual({ gte: ist(2026, 12, 1), lt: ist(2026, 12, 15) })
  })

  it('works with only one end', () => {
    expect(customRange('2026-12-01')).toEqual({ gte: ist(2026, 12, 1) })
    expect(customRange(undefined, '2026-12-14')).toEqual({ lt: ist(2026, 12, 15) })
  })

  it('the same day for both is one day', () => {
    expect(customRange('2026-12-14', '2026-12-14')).toEqual({ gte: ist(2026, 12, 14), lt: ist(2026, 12, 15) })
  })

  it('rejects dates that do not exist and from after to', () => {
    expect(() => customRange('2026-02-30')).toThrow(BadRequestException)
    expect(() => customRange('2026-13-01')).toThrow(BadRequestException)
    expect(() => customRange('2026-12-14', '2026-12-01')).toThrow(BadRequestException)
  })
})

describe('selected filter', () => {
  it('from/to without a date option means custom; nothing means any time', () => {
    expect(selectedDateFilter(undefined, '2026-12-01')).toBe('custom')
    expect(selectedDateFilter(undefined)).toBe('any')
    expect(selectedDateFilter('today', '2026-12-01')).toBe('today')
  })

  it('any time and custom without dates do not filter', () => {
    const r = dateRanges(NOW)
    expect(selectedDateRange('any', r)).toBeNull()
    expect(selectedDateRange('custom', r)).toBeNull()
    expect(selectedDateRange('today', r)).toBe(r.today)
  })
})

describe('dropdown counts', () => {
  const leads = [
    { createdAt: ist(2026, 12, 17, 9), platform: 'REDDIT' as const },
    { createdAt: ist(2026, 12, 17, 9), platform: 'FACEBOOK' as const },
    { createdAt: ist(2026, 12, 16, 21), platform: 'FACEBOOK' as const },
    { createdAt: ist(2026, 11, 20, 9), platform: 'LINKEDIN' as const },
  ]
  const ranges = dateRanges(NOW, '2026-12-16', '2026-12-16')

  it('no filters: every number counts all leads', () => {
    const { platformCounts, dateCounts } = dropdownCounts(leads, undefined, null, ranges)
    expect(platformCounts).toEqual({ ALL: 4, REDDIT: 1, FACEBOOK: 2, LINKEDIN: 1, X: 0 })
    expect(dateCounts).toMatchObject({ any: 4, today: 2, yesterday: 1, last7: 3, last30: 4, thisMonth: 3, lastMonth: 1, custom: 1 })
  })

  it('platform counts follow the date; date counts follow the platform', () => {
    const { platformCounts, dateCounts } = dropdownCounts(leads, 'FACEBOOK', ranges.today, ranges)
    expect(platformCounts).toEqual({ ALL: 2, REDDIT: 1, FACEBOOK: 1, LINKEDIN: 0, X: 0 })
    expect(dateCounts).toMatchObject({ any: 2, today: 1, yesterday: 1, lastMonth: 0 })
  })

  it('custom is 0 without dates', () => {
    expect(dropdownCounts(leads, undefined, null, dateRanges(NOW)).dateCounts.custom).toBe(0)
  })
})
