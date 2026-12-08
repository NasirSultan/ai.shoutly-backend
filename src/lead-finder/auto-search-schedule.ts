// When the automatic lead search runs: 9 AM and 9 PM India time.
// India has no daylight saving, so these are always 03:30 and 15:30 UTC.
export const AUTO_SEARCH_CRON = '0 9,21 * * *'
export const AUTO_SEARCH_TIMEZONE = 'Asia/Kolkata'

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000
const RUN_HOURS_IST = [9, 21]
const HOUR_MS = 3_600_000

/** The run times (ms) around `now`: yesterday's, today's and tomorrow's. */
function runTimes(now: number): number[] {
  const istMidnight = Math.floor((now + IST_OFFSET_MS) / (24 * HOUR_MS)) * 24 * HOUR_MS - IST_OFFSET_MS
  return [-1, 0, 1].flatMap((d) => RUN_HOURS_IST.map((h) => istMidnight + d * 24 * HOUR_MS + h * HOUR_MS))
}

/** Start of the current run window: the latest 9 AM / 9 PM IST at or before `now`. */
export function currentRunStart(now = Date.now()): Date {
  return new Date(Math.max(...runTimes(now).filter((t) => t <= now)))
}

/** The next 9 AM / 9 PM IST after `now`. */
export function nextRunAt(now = Date.now()): Date {
  return new Date(Math.min(...runTimes(now).filter((t) => t > now)))
}
