import { LeadPlatform } from '@prisma/client'
import { DateFilter, DateRange, dateRanges, inRange } from './date-filter'

// Lead list pages: always 10 leads per request, whatever page size the app asks for.
export const LEADS_PAGE_SIZE = 10

const PLATFORMS: LeadPlatform[] = ['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X']

/**
 * Numbers for the platform and date dropdowns. `leads` has every filter
 * applied except platform and date. Platform counts follow the chosen date;
 * date counts follow the chosen platform. `custom` is 0 when no dates are given.
 */
export function dropdownCounts(
  leads: { createdAt: Date; platform: LeadPlatform }[],
  platform: LeadPlatform | undefined,
  dateRange: DateRange | null,
  ranges: ReturnType<typeof dateRanges>,
) {
  const inDate = leads.filter((l) => inRange(l.createdAt, dateRange))
  const platformCounts = { ALL: inDate.length } as Record<LeadPlatform | 'ALL', number>
  for (const p of PLATFORMS) platformCounts[p] = inDate.filter((l) => l.platform === p).length

  const onPlatform = platform ? leads.filter((l) => l.platform === platform) : leads
  const dateCounts = { any: onPlatform.length } as Record<DateFilter, number>
  for (const [option, range] of Object.entries(ranges) as [Exclude<DateFilter, 'any'>, DateRange | null][]) {
    dateCounts[option] = range ? onPlatform.filter((l) => inRange(l.createdAt, range)).length : 0
  }
  return { platformCounts, dateCounts }
}

export interface LeadsPage {
  page: number
  pageSize: number
  total: number
  totalPages: number
  hasNextPage: boolean
  hasPrevPage: boolean
}

/** Page details for the response. A page past the end is allowed: it just has no leads. */
export function leadsPage(page: number | undefined, total: number): LeadsPage {
  const current = Math.max(Math.floor(page ?? 1), 1)
  const totalPages = Math.ceil(total / LEADS_PAGE_SIZE)
  return {
    page: current,
    pageSize: LEADS_PAGE_SIZE,
    total,
    totalPages,
    hasNextPage: current < totalPages,
    hasPrevPage: current > 1,
  }
}

/** Rows to skip for a page. */
export function leadsPageSkip(page: number | undefined): number {
  return (Math.max(Math.floor(page ?? 1), 1) - 1) * LEADS_PAGE_SIZE
}
