import { BadRequestException } from '@nestjs/common'

/**
 * Lead list date filter: by the day the lead was found (createdAt), in India
 * time (IST, no daylight saving). A day runs midnight to midnight IST.
 */
export const DATE_FILTERS = ['any', 'today', 'yesterday', 'last7', 'last30', 'thisMonth', 'lastMonth', 'custom'] as const
export type DateFilter = (typeof DATE_FILTERS)[number]

/** From `gte` (included) up to `lt` (not included); a missing end is open. */
export interface DateRange {
  gte?: Date
  lt?: Date
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000
const DAY_MS = 24 * 3_600_000

/** Midnight IST of the day `ms` falls in. */
function istDayStart(ms: number): number {
  return Math.floor((ms + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS
}

/** Midnight IST on the 1st of the month `ms` falls in, moved by `addMonths`. */
function istMonthStart(ms: number, addMonths = 0): number {
  const ist = new Date(ms + IST_OFFSET_MS)
  return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + addMonths, 1) - IST_OFFSET_MS
}

/** "2026-12-14" -> midnight IST of that day. Rejects dates that don't exist (2026-02-30). */
function parseDay(value: string, field: 'from' | 'to'): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  const utc = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
  if (!m || new Date(utc).toISOString().slice(0, 10) !== value) {
    throw new BadRequestException(`"${field}" must be a real date as YYYY-MM-DD`)
  }
  return utc - IST_OFFSET_MS
}

/** The custom range: from the start of `from` to the end of `to`, both included. null when neither is given. */
export function customRange(from?: string, to?: string): DateRange | null {
  if (!from && !to) return null
  const gte = from ? parseDay(from, 'from') : undefined
  const lt = to ? parseDay(to, 'to') + DAY_MS : undefined
  if (gte !== undefined && lt !== undefined && gte >= lt) {
    throw new BadRequestException('"from" must be on or before "to"')
  }
  return { ...(gte !== undefined ? { gte: new Date(gte) } : {}), ...(lt !== undefined ? { lt: new Date(lt) } : {}) }
}

/** Every option's range at `now` (custom: null when no dates are given). */
export function dateRanges(now: number, from?: string, to?: string): Record<Exclude<DateFilter, 'any'>, DateRange | null> {
  const today = istDayStart(now)
  const tomorrow = today + DAY_MS
  const range = (gte: number, lt: number): DateRange => ({ gte: new Date(gte), lt: new Date(lt) })
  return {
    today: range(today, tomorrow),
    yesterday: range(today - DAY_MS, today),
    // Today and the 6 days before it
    last7: range(today - 6 * DAY_MS, tomorrow),
    last30: range(today - 29 * DAY_MS, tomorrow),
    thisMonth: range(istMonthStart(now), istMonthStart(now, 1)),
    lastMonth: range(istMonthStart(now, -1), istMonthStart(now)),
    custom: customRange(from, to),
  }
}

/** The option asked for: `from`/`to` without a `date` mean custom; nothing means any time. */
export function selectedDateFilter(date?: DateFilter, from?: string, to?: string): DateFilter {
  if (date) return date
  return from || to ? 'custom' : 'any'
}

/** The range to filter by, or null for no date filter (any time, or custom without dates). */
export function selectedDateRange(filter: DateFilter, ranges: ReturnType<typeof dateRanges>): DateRange | null {
  return filter === 'any' ? null : ranges[filter]
}

export function inRange(at: Date, range: DateRange | null): boolean {
  if (!range) return true
  const t = at.getTime()
  return (!range.gte || t >= range.gte.getTime()) && (!range.lt || t < range.lt.getTime())
}
