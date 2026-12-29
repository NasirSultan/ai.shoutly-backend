import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { Prisma, PublicOpinionSearch } from '@prisma/client'
import { ApifyClient } from 'apify-client'
import OpenAI from 'openai'
import { prisma } from '../lib/prisma'
import {
  DEFAULT_SEARCH,
  LabelledPost,
  OpinionSearch,
  VIEWS,
  buildRuns,
  findPosts,
  labelPosts,
  removeDuplicates,
} from './public-opinion.core'
import { ListPostsDto } from './dto/list-posts.dto'
import { StartSearchDto } from './dto/start-search.dto'

export const POSTS_PAGE_SIZE = 20
export const SEARCHES_PAGE_SIZE = 20
/** A search still RUNNING after this long was stopped (server restart) */
const STALE_MINUTES = 20
const TOP_SUBJECTS = 10
/** Longest real post text kept, and of the post it answers or quotes */
const MAX_POST_TEXT = 3000
const MAX_CONTEXT_TEXT = 500

type ViewCounts = Record<(typeof VIEWS)[number], number>
const emptyCounts = (): ViewCounts => ({ negative: 0, neutral: 0, positive: 0 })

/** The search to run: the default one, or the topic and queries given. */
export function buildSearch(dto: StartSearchDto): OpinionSearch {
  const clean = (list?: string[]) => (list ?? []).map((q) => q.trim()).filter(Boolean)
  const queries = {
    xQueries: clean(dto.xQueries),
    redditTerms: clean(dto.redditTerms),
    facebookTerms: clean(dto.facebookTerms),
    linkedinTerms: clean(dto.linkedinTerms),
  }
  const hasQueries = Object.values(queries).some((list) => list.length)
  const days = dto.days ?? DEFAULT_SEARCH.days
  if (!dto.topic) {
    if (hasQueries) throw new BadRequestException('Give a topic with your own queries.')
    return { ...DEFAULT_SEARCH, days }
  }
  if (!hasQueries) throw new BadRequestException('A new topic needs X queries, or Reddit, Facebook or LinkedIn terms.')
  return { ...DEFAULT_SEARCH, topic: dto.topic.trim(), days, ...queries }
}

/** Totals, and by platform, speaker and subject, from grouped post counts. */
export function summarize(groups: { view: string; platform: string; speaker: string; subject: string; count: number }[]) {
  const totals = emptyCounts()
  const by = { platform: {}, speaker: {}, subject: {} } as Record<'platform' | 'speaker' | 'subject', Record<string, ViewCounts>>
  for (const g of groups) {
    const view = g.view as keyof ViewCounts
    if (!(view in totals)) continue
    totals[view] += g.count
    for (const key of ['platform', 'speaker', 'subject'] as const) (by[key][g[key]] ??= emptyCounts())[view] += g.count
  }
  const sum = (c: ViewCounts) => c.negative + c.neutral + c.positive
  const subjects = Object.entries(by.subject)
    .sort(([, a], [, b]) => sum(b) - sum(a))
    .slice(0, TOP_SUBJECTS)
    .map(([subject, counts]) => ({ subject, ...counts, total: sum(counts) }))
  return { total: sum(totals), totals, byPlatform: by.platform, bySpeaker: by.speaker, topSubjects: subjects }
}

@Injectable()
export class PublicOpinionService {
  private readonly logger = new Logger(PublicOpinionService.name)

  /** Starts a search in the background (1-3 minutes). One at a time. */
  async start(userId: string, dto: StartSearchDto) {
    const search = buildSearch(dto)
    const clients = this.clients()
    await this.failStale()
    if (await prisma.publicOpinionSearch.findFirst({ where: { status: 'RUNNING' }, select: { id: true } })) {
      throw new ConflictException('A search is already running. Please wait for it to finish.')
    }
    const row = await prisma.publicOpinionSearch.create({
      data: {
        topic: search.topic,
        days: search.days,
        xQueries: search.xQueries,
        redditTerms: search.redditTerms,
        facebookTerms: search.facebookTerms,
        linkedinTerms: search.linkedinTerms,
        createdById: userId,
      },
    })
    void this.run(row.id, search, clients)
    return this.toItem(row, emptyCounts())
  }

  /** Searches, labels and saves. Never throws: a failure is saved on the search. */
  async run(id: string, search: OpinionSearch, { apify, ai }: { apify: ApifyClient; ai: OpenAI }) {
    try {
      const { found, failedSearches } = await findPosts(
        apify,
        buildRuns(search),
        (m) => this.logger.log(m),
        (m) => this.logger.warn(m),
      )

      const posts = removeDuplicates(found)
      const labels = await labelPosts(ai, posts, search.topic, (m) => this.logger.warn(m))
      const labelled = posts.flatMap((p): LabelledPost[] => {
        const label = labels.get(p.id)
        return label && label !== 'not_relevant' ? [{ platform: p.platform, postedAt: p.postedAt, url: p.url, text: p.text, context: p.context, ...label }] : []
      })
      const counts = {
        found: found.length,
        duplicates: found.length - posts.length,
        notRelevant: [...labels.values()].filter((l) => l === 'not_relevant').length,
        notLabelled: posts.length - labels.size,
        used: labelled.length,
        failedSearches,
      }
      await prisma.$transaction([
        prisma.publicOpinionPost.createMany({
          data: labelled.map((p) => ({
            searchId: id,
            platform: p.platform,
            view: p.view,
            speaker: p.speaker,
            subject: p.subject.slice(0, 60),
            postedAt: p.postedAt ? new Date(p.postedAt) : null,
            url: p.url ?? null,
            text: p.text ? p.text.slice(0, MAX_POST_TEXT) : null,
            context: p.context ? p.context.slice(0, MAX_CONTEXT_TEXT) : null,
          })),
        }),
        prisma.publicOpinionSearch.update({ where: { id }, data: { status: 'DONE', counts, finishedAt: new Date() } }),
      ])
      this.logger.log(`Public opinion search ${id}: ${labelled.length} posts`)
    } catch (err) {
      const error = (err as Error).message?.slice(0, 500) || 'Search failed'
      this.logger.error(`Public opinion search ${id} failed: ${error}`)
      await prisma.publicOpinionSearch
        .update({ where: { id }, data: { status: 'FAILED', error, finishedAt: new Date() } })
        .catch(() => undefined)
    }
  }

  async list(page = 1) {
    await this.failStale()
    const [total, rows] = await Promise.all([
      prisma.publicOpinionSearch.count(),
      prisma.publicOpinionSearch.findMany({
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * SEARCHES_PAGE_SIZE,
        take: SEARCHES_PAGE_SIZE,
      }),
    ])
    const groups = rows.length
      ? await prisma.publicOpinionPost.groupBy({
          by: ['searchId', 'view'],
          where: { searchId: { in: rows.map((r) => r.id) } },
          _count: { _all: true },
        })
      : []
    const items = rows.map((row) => {
      const totals = emptyCounts()
      for (const g of groups) if (g.searchId === row.id && g.view in totals) totals[g.view as keyof ViewCounts] = g._count._all
      return this.toItem(row, totals)
    })
    return { page, pageSize: SEARCHES_PAGE_SIZE, total, totalPages: Math.ceil(total / SEARCHES_PAGE_SIZE), items }
  }

  /** The newest finished search, with its charts. */
  async latest() {
    const row = await prisma.publicOpinionSearch.findFirst({ where: { status: 'DONE' }, orderBy: { createdAt: 'desc' } })
    if (!row) throw new NotFoundException('No finished search yet')
    return this.withSummary(row)
  }

  async get(id: string) {
    await this.failStale()
    return this.withSummary(await this.find(id))
  }

  /** `reply` is the asking user's own saved reply: searches are shared, replies are not. */
  async posts(id: string, query: ListPostsDto, userId: string) {
    await this.find(id)
    const page = query.page ?? 1
    const where: Prisma.PublicOpinionPostWhereInput = {
      searchId: id,
      ...(query.view && { view: query.view }),
      ...(query.speaker && { speaker: query.speaker }),
      ...(query.platform && { platform: query.platform }),
      ...(query.subject && { subject: query.subject.trim().toLowerCase() }),
    }
    const [total, rows] = await Promise.all([
      prisma.publicOpinionPost.count({ where }),
      prisma.publicOpinionPost.findMany({
        where,
        orderBy: [{ postedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
        skip: (page - 1) * POSTS_PAGE_SIZE,
        take: POSTS_PAGE_SIZE,
        select: { id: true, platform: true, view: true, speaker: true, subject: true, summary: true, text: true, context: true, postedAt: true, url: true, replies: { where: { userId }, select: { reply: true } } },
      }),
    ])
    const items = rows.map(({ replies, ...post }) => ({ ...post, reply: replies[0]?.reply ?? null }))
    return { page, pageSize: POSTS_PAGE_SIZE, total, totalPages: Math.ceil(total / POSTS_PAGE_SIZE), items }
  }

  async remove(id: string) {
    const row = await this.find(id)
    if (row.status === 'RUNNING') throw new ConflictException('This search is still running.')
    await prisma.publicOpinionSearch.delete({ where: { id } })
    return { deleted: true }
  }

  private async find(id: string) {
    const row = await prisma.publicOpinionSearch.findUnique({ where: { id } })
    if (!row) throw new NotFoundException('Search not found')
    return row
  }

  private async withSummary(row: PublicOpinionSearch) {
    const groups = await prisma.publicOpinionPost.groupBy({
      by: ['view', 'platform', 'speaker', 'subject'],
      where: { searchId: row.id },
      _count: { _all: true },
    })
    const summary = summarize(groups.map((g) => ({ ...g, count: g._count._all })))
    return { ...this.toItem(row, summary.totals), ...summary }
  }

  private toItem(row: PublicOpinionSearch, totals: ViewCounts) {
    return {
      id: row.id,
      topic: row.topic,
      days: row.days,
      xQueries: row.xQueries,
      redditTerms: row.redditTerms,
      facebookTerms: row.facebookTerms,
      linkedinTerms: row.linkedinTerms,
      status: row.status,
      error: row.error,
      counts: row.counts,
      totals,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    }
  }

  /** A search the server stopped (restart) would stay RUNNING for ever. */
  private async failStale() {
    await prisma.publicOpinionSearch.updateMany({
      where: { status: 'RUNNING', createdAt: { lt: new Date(Date.now() - STALE_MINUTES * 60_000) } },
      data: { status: 'FAILED', error: 'Stopped before it finished. Please search again.', finishedAt: new Date() },
    })
  }

  private clients() {
    const { APIFY_TOKEN, DEEPSEEK_API_KEY } = process.env
    if (!APIFY_TOKEN || !DEEPSEEK_API_KEY) throw new ServiceUnavailableException('Search is not set up on the server.')
    return {
      apify: new ApifyClient({ token: APIFY_TOKEN }),
      ai: new OpenAI({ apiKey: DEEPSEEK_API_KEY, baseURL: 'https://api.deepseek.com' }),
    }
  }
}
