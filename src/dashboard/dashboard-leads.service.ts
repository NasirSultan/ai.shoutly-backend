import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { RedisService } from '../common/redis/redis.service'
import { readDailySearch } from '../lead-finder/daily-search'
import { hasLeadFinderAccess, LeadFinderUser } from '../lead-finder/lead-finder-access'
import { leadFinderConfig } from '../lead-finder/lead-finder.types'

const DAY_MS = 24 * 3600 * 1000
// A NEW lead with at least this score counts as hot.
const HOT_SCORE = 80
const TOP_LEADS = 5
const SNIPPET_CHARS = 320

const ts = (d: Date) => Prisma.sql`${d.toISOString()}::timestamp`
const iso = (column: string) => Prisma.raw(`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`)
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

/** Button state for "Get leads". `searchesLeft` null = no limit (admin). */
export function buildSearchState(
  allowed: boolean,
  profileId: string | null,
  daily: { lastSearchedAt: string | null; searchesLeftToday: number | null },
  now: Date,
) {
  const usedUp = daily.searchesLeftToday === 0
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  return {
    profileId,
    lastSearchedAt: daily.lastSearchedAt,
    searchesLeftToday: daily.searchesLeftToday,
    canSearch: allowed && !!profileId && !usedUp,
    nextSearchAt: allowed && usedUp ? tomorrow.toISOString() : null,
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
    const { minScore, minRelevance, staleDays } = leadFinderConfig()
    const staleBefore = now.getTime() - staleDays * DAY_MS

    const [allowed, daily, [{ data }]] = await Promise.all([
      hasLeadFinderAccess(user),
      readDailySearch(this.redis, user.id, user.role === 'SUPERADMIN'),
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
              'positive', count(*) FILTER (WHERE p.sentiment = 'POSITIVE'),
              'neutral', count(*) FILTER (WHERE p.sentiment = 'NEUTRAL'),
              'negative', count(*) FILTER (WHERE p.sentiment = 'NEGATIVE')
            )
            FROM "lead_finder_leads" l
            JOIN "lead_finder_raw_posts" p ON p.id = l."rawPostId"
            WHERE l."userId" = ${user.id}
          ),
          'byDay', (
            SELECT coalesce(json_agg(d), '[]'::json) FROM (
              SELECT date("createdAt")::text AS day, count(*) AS leads
              FROM "lead_finder_leads"
              WHERE "userId" = ${user.id} AND "createdAt" >= ${ts(weekStart)} AND "createdAt" < ${ts(weekEnd)}
              GROUP BY 1
            ) d
          ),
          'topLeads', (
            SELECT coalesce(json_agg(t), '[]'::json) FROM (
              SELECT l.id, l.status::text AS status, l.score, l.relevance,
                     coalesce(l.reply, '') <> '' AS "hasReply",
                     ${iso('l."createdAt"')} AS "createdAt",
                     p.platform::text AS platform, p.source, p.title,
                     left(p.body, 1000) AS body, p.need, p.author,
                     p."authorAvatar", p.url, p.sentiment::text AS sentiment,
                     ${iso('p."postedAt"')} AS "postedAt"
              FROM "lead_finder_leads" l
              JOIN "lead_finder_raw_posts" p ON p.id = l."rawPostId"
              WHERE l."userId" = ${user.id} AND l.status = 'NEW'
              ORDER BY l.score DESC, l.relevance DESC, l."createdAt" DESC
              LIMIT ${TOP_LEADS}
            ) t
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
        message: allowed ? null : 'Lead Finder is available on paid plans. Upgrade to find leads.',
      },
      search: buildSearchState(allowed, data.profileId, daily, now),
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
      byPlatform: { reddit: c.reddit, facebook: c.facebook },
      bySentiment: { positive: c.positive, neutral: c.neutral, negative: c.negative },
      thisWeek: {
        start: dayKey(weekStart),
        end: dayKey(new Date(weekEnd.getTime() - DAY_MS)),
        days: Array.from({ length: 7 }, (_, i) => {
          const date = dayKey(new Date(weekStart.getTime() + i * DAY_MS))
          return { date, leads: perDay.get(date) ?? 0 }
        }),
      },
      topLeads: data.topLeads.map((l: any) => ({
        id: l.id,
        status: l.status,
        score: l.score,
        relevance: l.relevance,
        lowerMatch: l.score < minScore || l.relevance < minRelevance,
        isStale: !l.postedAt || new Date(l.postedAt).getTime() < staleBefore,
        hasReply: l.hasReply,
        createdAt: l.createdAt,
        post: {
          platform: l.platform,
          source: l.source,
          title: l.title,
          snippet: snippet(l.body),
          need: l.need,
          author: l.author,
          authorAvatar: l.authorAvatar,
          url: l.url,
          sentiment: l.sentiment,
          postedAt: l.postedAt,
        },
      })),
    }
  }
}

function snippet(body: string) {
  const clean = body.replace(/\s+/g, ' ').trim()
  return clean.length > SNIPPET_CHARS ? `${clean.slice(0, SNIPPET_CHARS).trimEnd()}…` : clean
}
