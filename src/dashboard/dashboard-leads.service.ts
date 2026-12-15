import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { DailySearchState } from '../lead-finder/daily-search'
import { readSearchState } from '../lead-finder/search-state'
import { hasLeadFinderAccess, LEAD_FINDER_UPGRADE_MESSAGE, LeadFinderUser } from '../lead-finder/lead-finder-access'

const DAY_MS = 24 * 3600 * 1000
// A NEW lead with at least this score counts as hot.
const HOT_SCORE = 80

const ts = (d: Date) => Prisma.sql`${d.toISOString()}::timestamp`
const dayKey = (d: Date) => d.toISOString().slice(0, 10)

/** Monday 00:00 UTC of the week `now` is in. */
export function weekStartUtc(now: Date): Date {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return new Date(today - ((now.getUTCDay() + 6) % 7) * DAY_MS)
}

/** Whole percent, or null when there is nothing to divide by. */
export function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 100) : null
}

/**
 * Button state for "Get leads". Leads update automatically at 9 AM / 9 PM IST;
 * the button is only for the first search or when an automatic one failed.
 * `searchesLeft` null = no limit (admin).
 */
export function buildSearchState(allowed: boolean, profileId: string | null, daily: DailySearchState) {
  const usedUp = daily.searchesLeftToday === 0
  return {
    profileId,
    lastSearchedAt: daily.lastSearchedAt,
    searchesLeftToday: daily.searchesLeftToday,
    canSearch: allowed && !!profileId && !usedUp,
    // When new leads come in by themselves.
    nextSearchAt: allowed ? daily.nextAutoSearchAt : null,
  }
}

/** Lead Finder numbers for the dashboard. One SQL query, like DashboardService. */
@Injectable()
export class DashboardLeadsService {
  constructor(private readonly redis: RedisService) {}

  async getLeads(user: LeadFinderUser) {
    const now = new Date()
    const weekStart = weekStartUtc(now)
    const weekEnd = new Date(weekStart.getTime() + 7 * DAY_MS)
    const lastWeekStart = new Date(weekStart.getTime() - 7 * DAY_MS)

    const [allowed, daily, [{ data }]] = await Promise.all([
      hasLeadFinderAccess(user),
      readSearchState(this.redis, user),
      prisma.$queryRaw<Array<{ data: any }>>`
        SELECT json_build_object(
          'profileId', (
            SELECT id FROM "lead_finder_search_profiles"
            WHERE "userId" = ${user.id}
            ORDER BY auto DESC, "createdAt" DESC
            LIMIT 1
          ),
          'counts', (
            SELECT json_build_object(
              'all', count(*),
              'new', count(*) FILTER (WHERE l.status = 'NEW'),
              'replied', count(*) FILTER (WHERE l.status = 'REPLIED'),
              'dismissed', count(*) FILTER (WHERE l.status = 'DISMISSED'),
              'hot', count(*) FILTER (WHERE l.status = 'NEW' AND l.score >= ${HOT_SCORE}),
              'thisWeek', count(*) FILTER (WHERE l."createdAt" >= ${ts(weekStart)}),
              'lastWeek', count(*) FILTER (WHERE l."createdAt" >= ${ts(lastWeekStart)} AND l."createdAt" < ${ts(weekStart)}),
              'reddit', count(*) FILTER (WHERE p.platform = 'REDDIT'),
              'facebook', count(*) FILTER (WHERE p.platform = 'FACEBOOK'),
              'linkedin', count(*) FILTER (WHERE p.platform::text = 'LINKEDIN'),
              'x', count(*) FILTER (WHERE p.platform::text = 'X'),
              'positive', count(*) FILTER (WHERE p.sentiment = 'POSITIVE'),
              'neutral', count(*) FILTER (WHERE p.sentiment = 'NEUTRAL'),
              'negative', count(*) FILTER (WHERE p.sentiment = 'NEGATIVE')
            )
            FROM "lead_finder_leads" l
            JOIN "lead_finder_raw_posts" p ON p.id = l."rawPostId"
            -- Possible spam is hidden in Lead Finder, so it isn't counted here either.
            WHERE l."userId" = ${user.id} AND p."spamReason" IS NULL
          ),
          'byDay', (
            SELECT coalesce(json_agg(d), '[]'::json) FROM (
              SELECT date(l."createdAt")::text AS day, count(*) AS leads
              FROM "lead_finder_leads" l
              JOIN "lead_finder_raw_posts" p ON p.id = l."rawPostId"
              WHERE l."userId" = ${user.id} AND p."spamReason" IS NULL
                AND l."createdAt" >= ${ts(weekStart)} AND l."createdAt" < ${ts(weekEnd)}
              GROUP BY 1
            ) d
          )
        ) AS data
      `,
    ])

    const c = data.counts
    const perDay = new Map<string, number>(data.byDay.map((r: any) => [r.day, Number(r.leads)]))

    return {
      // Saved leads stay visible when a plan ends; only searching is locked.
      access: {
        allowed,
        message: allowed ? null : LEAD_FINDER_UPGRADE_MESSAGE,
      },
      search: buildSearchState(allowed, data.profileId, daily),
      totals: {
        all: c.all,
        new: c.new,
        replied: c.replied,
        dismissed: c.dismissed,
        hot: c.hot,
        replyRate: percent(c.replied, c.all - c.dismissed),
      },
      growth: {
        thisWeek: c.thisWeek,
        lastWeek: c.lastWeek,
        growthPct: percent(c.thisWeek - c.lastWeek, c.lastWeek),
      },
      byPlatform: { reddit: c.reddit, facebook: c.facebook, linkedin: c.linkedin, x: c.x },
      bySentiment: { positive: c.positive, neutral: c.neutral, negative: c.negative },
      thisWeek: {
        start: dayKey(weekStart),
        end: dayKey(new Date(weekEnd.getTime() - DAY_MS)),
        days: Array.from({ length: 7 }, (_, i) => {
          const date = dayKey(new Date(weekStart.getTime() + i * DAY_MS))
          return { date, leads: perDay.get(date) ?? 0 }
        }),
      },
    }
  }
}
