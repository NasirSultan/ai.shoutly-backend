import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { LeadArea, Prisma, SearchProfile } from '@prisma/client'
import { createHash } from 'crypto'
import OpenAI from 'openai'
import { prisma } from '../lib/prisma'
import { AiUsageLogService } from '../ai-usage/ai-usage-log.service'
import { RedisService } from '../common/redis/redis.service'
import { MonitoringService } from '../monitoring/monitoring.service'
import { readKeywords, toOrigin, USER_KEYWORD_MAX } from '../website-watcher/website-watcher.util'
import { LeadFinderUser, assertLeadFinderAccess } from '../lead-finder/lead-finder-access'
import { normalizeTerms } from '../lead-finder/query-key'
import { enabledPlatforms } from '../lead-finder/lead-finder.types'
import { DailySearchState } from '../lead-finder/daily-search'
import { readSearchState } from '../lead-finder/search-state'
import { CreateSearchProfileDto, UpdateSearchProfileDto } from './dto/search-profile.dto'
import { SetLocationDto } from './dto/set-location.dto'
import { PlaceNames, normalizePlace, recomputeLocationMatches } from '../lead-finder/location'
import { RedditSource, SubredditInfo } from '../lead-finder/sources/reddit.source'
import { withCertificationSubreddits } from './certification-subreddits'

const CHAT_MODEL = 'deepseek-chat'
const MAX_PROFILES_PER_USER = 10
// Suggestions only change when the user's analysis or keywords change.
const SUGGESTION_CACHE_SECONDS = 24 * 60 * 60
const SUBREDDIT_NAME = /^[A-Za-z0-9_]{2,21}$/
// Words that also show up in real buyers' posts ("a free app", "need help"),
// so they are never suggested as exclusions even if the AI proposes them.
const TOO_BROAD_EXCLUSIONS = new Set(['free', 'cheap', 'help', 'need', 'hire', 'hiring', 'looking', 'app', 'website', 'job'])
// The automatic profile searches for a few AI buyer phrases plus the user's
// own keywords. Facebook only searches the first few, so buyer phrases go first.
const AUTO_BUYER_PHRASES = 4
const AUTO_SEARCH_KEYWORDS = 12
// Used when the AI can't suggest exclusions: people selling, not buying.
const DEFAULT_EXCLUSIONS = ['[for hire]', 'looking for work', 'open to work']

// Place names and local subreddits only change when the location does.
const PLACE_CACHE_SECONDS = 30 * 24 * 60 * 60
const MAX_LOCAL_SUBREDDITS = 3
const MAX_PLACE_NAMES = 30

/** What the AI returns for a location (cached per location, shared by everyone there). */
export interface PlaceSuggestions {
  city: string | null
  state: string | null
  country: string | null
  names: PlaceNames
  citySubreddits: string[]
  stateSubreddits: string[]
  countrySubreddits: string[]
}

/** Smaller local subreddits rarely have anyone asking to hire. */
const MIN_LOCAL_SUBSCRIBERS = 1000

/**
 * Orders local subreddits by real member counts from a Reddit subreddit
 * search for the place. Keeps the AI's suggestions that Reddit confirms, plus
 * results named after the place (r/kolkata, r/kolkatacity), biggest first.
 * With no search results (mock mode, Apify down) the AI's list is kept as is.
 */
export function rankLocalSubreddits(aiList: string[], found: SubredditInfo[], placeName: string | null): string[] {
  if (!found.length) return aiList
  const token = normalizePlace(placeName).replace(/ /g, '')
  return found
    .filter((s) => s.subscribers >= MIN_LOCAL_SUBSCRIBERS && (aiList.includes(s.name) || (!!token && s.name.includes(token))))
    .sort((a, b) => b.subscribers - a.subscribers)
    .map((s) => s.name)
    .filter((name) => SUBREDDIT_NAME.test(name))
    .slice(0, MAX_LOCAL_SUBREDDITS)
}

/** Local subreddits searched for an area: closest first, at most three. */
export function subredditsForArea(area: LeadArea, place: PlaceSuggestions): string[] {
  const pick =
    area === 'NEARBY'
      ? [...place.citySubreddits.slice(0, 2), ...place.stateSubreddits.slice(0, 1)]
      : area === 'STATE'
        ? [...place.stateSubreddits.slice(0, 2), ...place.citySubreddits.slice(0, 1)]
        : area === 'COUNTRY'
          ? place.countrySubreddits
          : []
  return [...new Set(pick)].slice(0, MAX_LOCAL_SUBREDDITS)
}

/** Turns the AI's JSON into place suggestions, keeping the user's own spelling as a fallback. */
export function parsePlaceSuggestions(
  data: any,
  input: { country: string | null; state: string | null; city: string | null },
): PlaceSuggestions {
  const text = (v: unknown) =>
    typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'null' ? v.trim().slice(0, 80) : null
  const names = (list: unknown, ...own: (string | null)[]) =>
    [...new Set([...own, ...(Array.isArray(list) ? list.map(String) : [])].map((n) => normalizePlace(n)).filter(Boolean))].slice(
      0,
      MAX_PLACE_NAMES,
    )
  const subs = (v: unknown) =>
    normalizeTerms(Array.isArray(v) ? v.map(String) : [])
      .filter((s) => SUBREDDIT_NAME.test(s))
      .slice(0, MAX_LOCAL_SUBREDDITS)

  const city = text(data?.city) ?? input.city
  const state = text(data?.state) ?? input.state
  const country = text(data?.country) ?? input.country
  return {
    city,
    state,
    country,
    names: {
      // The user's own spelling counts too ("calcutta" typed, "Kolkata" stored).
      nearby: city ? names(data?.nearbyNames, city, input.city) : [],
      state: state ? names(data?.stateNames, state, input.state) : [],
      country: country ? names(data?.countryNames, country, input.country) : [],
    },
    citySubreddits: city ? subs(data?.citySubreddits) : [],
    stateSubreddits: state ? subs(data?.stateSubreddits) : [],
    countrySubreddits: country ? subs(data?.countrySubreddits) : [],
  }
}

/** What the AI suggests from the Website Analysis (cached per input). */
interface SearchSuggestions {
  suggestedName: string
  /** Phrases a buyer would write */
  keywords: string[]
  /** One buyer phrase per service keyword, same order (searched on Facebook, LinkedIn and X) */
  facebookPhrases: string[]
  subreddits: string[]
  exclusions: string[]
}

/** GET /search-profiles/auto: the user's automatic profile, or what is missing to build it. */
/** Includes when "Get leads" is available and when leads update automatically (DailySearchState). */
export interface AutoProfileState extends DailySearchState {
  /** true = there is a profile and "Get leads" can run */
  ready: boolean
  /** What the user still needs to set up */
  missing: 'keywords'[]
  /** The user's own Website Analysis keywords (what they sell) */
  keywords: string[]
  /** AI phrases a buyer would write, searched as well as the keywords */
  buyerPhrases: string[]
  profile: SearchProfile | null
  /** Admins have no search limit */
  isAdmin: boolean
}

const deepseek = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseURL: 'https://api.deepseek.com',
})

export interface ProfileSuggestions {
  /** false = the user hasn't run Website Analysis yet, so there is nothing to suggest from */
  analysed: boolean
  source: 'WEBSITE' | 'DESCRIPTION' | null
  summary: string | null
  /** The user's own Website Analysis keywords (what they offer) */
  serviceKeywords: string[]
  suggestedName: string | null
  /** Phrases buyers use when they want to hire for those services */
  keywords: string[]
  subreddits: string[]
  exclusions: string[]
}

/** Keeps the user's own wording for display, but trims, drops blanks and duplicates. */
function cleanList(list: string[] | undefined, max = 20, maxLength = 80): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list ?? []) {
    const value = String(item).trim().replace(/\s+/g, ' ').slice(0, maxLength)
    const key = value.toLowerCase()
    if (value && !seen.has(key)) {
      seen.add(key)
      out.push(value)
    }
    if (out.length >= max) break
  }
  return out
}

@Injectable()
export class SearchProfilesService {
  private readonly logger = new Logger(SearchProfilesService.name)

  // MonitoringService comes from the global MonitoringCoreModule.
  constructor(
    private readonly aiUsageLogService: AiUsageLogService,
    private readonly redisService: RedisService,
    private readonly monitoring: MonitoringService,
    private readonly reddit: RedditSource,
  ) {}

  /**
   * Profile suggestions from the user's own Website Analysis (saved keywords
   * plus the website or business-description summary). One DeepSeek call turns
   * "what I offer" into what buyers write, plus subreddits and words to exclude.
   */
  async getSuggestions(user: LeadFinderUser): Promise<ProfileSuggestions> {
    await assertLeadFinderAccess(user)
    const analysis = await this.loadWebsiteAnalysis(user.id)
    if (!analysis) {
      return {
        analysed: false,
        source: null,
        summary: null,
        serviceKeywords: [],
        suggestedName: null,
        keywords: [],
        subreddits: [],
        exclusions: [],
      }
    }

    const ai = await this.cachedSuggestions(user.id, analysis.summary, analysis.keywords)
    return {
      analysed: true,
      source: analysis.source,
      summary: analysis.summary,
      serviceKeywords: analysis.keywords,
      ...ai,
    }
  }

  /**
   * The user's one automatic profile, built from data they already have:
   * their Website Analysis summary and keywords (what they sell; the keywords
   * are also used for scoring). What is searched is those keywords plus a few
   * AI buyer phrases. Called each time Lead Finder opens, so a change to the
   * business or keywords is picked up without the user doing anything.
   */
  async syncAutoProfile(user: LeadFinderUser): Promise<AutoProfileState> {
    await assertLeadFinderAccess(user)
    const isAdmin = user.role === 'SUPERADMIN'
    const [analysis, daily] = await Promise.all([
      this.loadWebsiteAnalysis(user.id),
      readSearchState(this.redisService, user),
    ])
    const limits = { isAdmin, ...daily }
    const missing: AutoProfileState['missing'] = []
    if (!analysis) missing.push('keywords')

    const existing = await prisma.searchProfile.findFirst({ where: { userId: user.id, auto: true } })
    // A demo's search is used: keep its profile and leads as they are.
    if (user.isDemo && existing && daily.searchesLeftToday === 0) return this.toAutoState(existing, missing, limits)
    if (!analysis) {
      return { ready: false, missing, keywords: [], buyerPhrases: [], profile: null, ...limits }
    }

    const topicKeywords = analysis.keywords
    // AI phrases are a bonus: if the AI is down, search the user's own keywords.
    let ai: SearchSuggestions | null = null
    try {
      ai = await this.cachedSuggestions(user.id, analysis.summary, topicKeywords)
    } catch {
      ai = null
    }

    const sameTopic =
      !!existing && existing.topicKeywords.join('|') === topicKeywords.join('|')
    // A failed AI call must not replace a good profile with a weaker one.
    if (!ai && existing && sameTopic) return this.toAutoState(existing, missing, limits)

    const buyerPhrases = (ai?.keywords ?? [])
      .filter((k) => !topicKeywords.includes(k))
      .slice(0, AUTO_BUYER_PHRASES)
    const data = {
      name: 'My leads',
      summary: analysis.summary?.slice(0, 500) ?? null,
      keywords: cleanList([...buyerPhrases, ...topicKeywords], AUTO_SEARCH_KEYWORDS),
      subreddits: ai?.subreddits ?? [],
      exclusions: ai?.exclusions.length ? ai.exclusions : DEFAULT_EXCLUSIONS,
      platforms: enabledPlatforms(),
      topicKeywords,
      facebookPhrases: buyerPhrasesFor(topicKeywords, ai?.facebookPhrases),
    }

    if (existing) {
      const unchanged = (['name', 'summary', 'keywords', 'subreddits', 'exclusions', 'platforms', 'topicKeywords', 'facebookPhrases'] as const).every(
        (k) => JSON.stringify(existing[k]) === JSON.stringify(data[k]),
      )
      const profile = unchanged ? existing : await prisma.searchProfile.update({ where: { id: existing.id }, data })
      if (!sameTopic) {
        // New keywords mean a different kind of buyer: open leads found for the
        // old keywords would show up as wrong leads. Leads the user replied to
        // or dismissed stay (dismissed ones also keep the post from coming back),
        // and so do leads a hand-made search profile also found.
        const cleared = await prisma.finderLead.deleteMany({
          where: { userId: user.id, status: 'NEW', profiles: { every: { profileId: existing.id } } },
        })
        if (cleared.count) this.logger.log(`Keywords changed for user ${user.id}: cleared ${cleared.count} open leads`)
      }
      return this.toAutoState(profile, missing, limits)
    }

    try {
      const profile = await prisma.searchProfile.create({ data: { userId: user.id, auto: true, ...data } })
      return this.toAutoState(profile, missing, limits)
    } catch (err) {
      // Two tabs opened at once: the unique index let only one create it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const profile = await prisma.searchProfile.findFirst({ where: { userId: user.id, auto: true } })
        if (profile) return this.toAutoState(profile, missing, limits)
      }
      throw err
    }
  }

  /**
   * Saves where the business is and how far it serves, on the user's
   * automatic profile. One AI call (cached per location) turns the place into
   * its local subreddits and the names a post may use for it (Calcutta,
   * Salt Lake, Howrah...), then every lead is re-matched to the new location.
   * The next "Get leads" runs the local search (it has its own cache key).
   */
  async setLocation(user: LeadFinderUser, dto: SetLocationDto) {
    await assertLeadFinderAccess(user)
    const profile = await prisma.searchProfile.findFirst({ where: { userId: user.id, auto: true } })
    if (!profile) {
      throw new BadRequestException('Set up Lead Finder first (Website Analysis keywords), then choose your location.')
    }

    const clean = (v?: string) => v?.trim().replace(/\s+/g, ' ') || null
    const input = { country: clean(dto.country), state: clean(dto.state), city: clean(dto.city) }
    const required: Record<LeadArea, (keyof typeof input)[]> = {
      NEARBY: ['country', 'city'],
      STATE: ['country', 'state'],
      COUNTRY: ['country'],
      WORLDWIDE: [],
    }
    const missing = required[dto.area].filter((k) => !input[k])
    if (missing.length) throw new BadRequestException(`Please fill in: ${missing.join(', ')}.`)

    const place = input.country || input.state || input.city ? await this.cachedPlace(input) : null
    const updated = await prisma.searchProfile.update({
      where: { id: profile.id },
      data: {
        area: dto.area,
        // The AI's standard spelling (Kolkata for "calcutta") is what gets searched.
        country: place?.country ?? null,
        state: place?.state ?? null,
        city: place?.city ?? null,
        localSubreddits: place ? subredditsForArea(dto.area, place) : [],
        placeNames: place ? (place.names as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    })
    await recomputeLocationMatches(user.id, updated.placeNames)
    return updated
  }

  private async cachedPlace(input: { country: string | null; state: string | null; city: string | null }) {
    const cacheKey = `lead-finder:place:${createHash('sha1')
      .update(JSON.stringify([input.country, input.state, input.city].map((v) => normalizePlace(v))))
      .digest('hex')}`
    try {
      const cached = await this.redisService.getClient().get(cacheKey)
      if (cached) return JSON.parse(String(cached)) as PlaceSuggestions
    } catch {
      // Cache down: ask the AI.
    }
    const { place, fromAi } = await this.suggestPlace(input)
    // Only cache real AI answers, so a fallback is retried next time.
    if (fromAi) {
      try {
        await this.redisService.getClient().set(cacheKey, JSON.stringify(place), { EX: PLACE_CACHE_SECONDS })
      } catch (err) {
        this.logger.warn(`Place cache unavailable: ${(err as Error).message}`)
      }
    }
    return place
  }

  /**
   * Standard names, aliases and local subreddits for a place. If the AI is
   * down, the user's own spelling is used and there is no local Reddit
   * search, so saving a location never fails because of the AI.
   */
  private async suggestPlace(input: {
    country: string | null
    state: string | null
    city: string | null
  }): Promise<{ place: PlaceSuggestions; fromAi: boolean }> {
    const prompt = `A business is located here. Help find social media posts from people near it.

Country: ${input.country ?? '(not given)'}
State / region: ${input.state ?? '(not given)'}
City: ${input.city ?? '(not given)'}

Return ONLY a JSON object:
{
  "city": "standard English name of the city, or null",
  "state": "standard English name of the state/region (fill it in from the city if not given), or null",
  "country": "standard English name of the country (fill it in if not given), or null",
  "nearbyNames": ["lowercase names a local post might use for the city or places within about 30 km: the city, old names and common spellings (e.g. calcutta), well-known neighbourhoods and districts, and nearby towns. Up to 25"],
  "stateNames": ["lowercase names for the state: full name and common short forms (e.g. west bengal, wb, bengal)"],
  "countryNames": ["lowercase names for the country (e.g. india, bharat)"],
  "citySubreddits": ["up to 3 REAL, active subreddits for the city, no r/ prefix (e.g. kolkata). Empty if unsure"],
  "stateSubreddits": ["up to 3 REAL, active subreddits for the state/region. Empty if unsure"],
  "countrySubreddits": ["up to 3 REAL, active subreddits where people in this country ask for local services or businesses. Empty if unsure"]
}
List subreddits from most active to least, and only ones whose main purpose is that place (never a general subreddit for a city list). Never invent subreddit names; leave a list empty instead.`

    try {
      const completion = await deepseek.chat.completions.create({
        model: CHAT_MODEL,
        messages: [{ role: 'user', content: prompt }],
        response_format: { type: 'json_object' },
        temperature: 0,
        max_tokens: 900,
      })
      this.aiUsageLogService.logText({
        userId: null,
        provider: 'DEEPSEEK',
        model: CHAT_MODEL,
        operation: 'TEXT_GENERATION',
        promptTokens: completion.usage?.prompt_tokens ?? 0,
        completionTokens: completion.usage?.completion_tokens ?? 0,
        metadata: { step: 'lead_finder_place' },
      })
      const data = JSON.parse(completion.choices[0]?.message?.content ?? '')
      const place = parsePlaceSuggestions(data, input)
      // The AI can't tell which subreddits are active (it put r/calcutta
      // before r/kolkata, which has ~490k members), so Reddit decides.
      const [city, state, country] = await Promise.all([
        this.searchSubreddits(place.city),
        this.searchSubreddits(place.state),
        this.searchSubreddits(place.country),
      ])
      place.citySubreddits = rankLocalSubreddits(place.citySubreddits, city, place.city)
      place.stateSubreddits = rankLocalSubreddits(place.stateSubreddits, state, place.state)
      place.countrySubreddits = rankLocalSubreddits(place.countrySubreddits, country, place.country)
      return { place, fromAi: true }
    } catch (error: any) {
      void this.monitoring.recordServiceError('deepseek', error)
      this.logger.warn(`DeepSeek place suggestions failed, using the typed location: ${error?.message ?? error}`)
      return { place: parsePlaceSuggestions(null, input), fromAi: false }
    }
  }

  /** Reddit's subreddit search for a place name; [] when it can't run (keeps the AI's list). */
  private async searchSubreddits(name: string | null): Promise<SubredditInfo[]> {
    if (!name) return []
    try {
      return await this.reddit.findSubreddits(name)
    } catch (err) {
      this.logger.warn(`Subreddit search for "${name}" failed, keeping the AI's list: ${(err as Error).message}`)
      return []
    }
  }

  private toAutoState(
    profile: SearchProfile,
    missing: AutoProfileState['missing'],
    limits: DailySearchState & { isAdmin: boolean },
  ): AutoProfileState {
    return {
      ...limits,
      ready: true,
      missing,
      keywords: profile.topicKeywords,
      buyerPhrases: profile.keywords.filter((k) => !profile.topicKeywords.includes(k)),
      profile,
    }
  }

  /** AI buyer phrases, subreddits and exclusions, cached until the inputs change. */
  private async cachedSuggestions(userId: string, summary: string | null, keywords: string[]): Promise<SearchSuggestions> {
    const ai = await this.aiSuggestions(userId, summary, keywords)
    // After the cache, so a change to the rule needs no new AI lists.
    return { ...ai, subreddits: withCertificationSubreddits(ai.subreddits, keywords) }
  }

  private async aiSuggestions(userId: string, summary: string | null, keywords: string[]) {
    // v4: Facebook phrases: "can anyone recommend" for local services, "looking for" for the rest.
    const cacheKey = `lead-finder:suggestions:v4:${userId}:${createHash('sha1')
      .update(JSON.stringify([summary, keywords]))
      .digest('hex')}`
    const cached = await this.readCache(cacheKey)
    if (cached) return cached
    const ai = await this.suggestSearch(summary, keywords)
    await this.writeCache(cacheKey, ai)
    return ai
  }

  list(user: LeadFinderUser) {
    return prisma.searchProfile.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } })
  }

  async get(user: LeadFinderUser, id: string) {
    const profile = await prisma.searchProfile.findFirst({ where: { id, userId: user.id } })
    if (!profile) throw new NotFoundException('Search profile not found')
    return profile
  }

  async create(user: LeadFinderUser, dto: CreateSearchProfileDto) {
    await assertLeadFinderAccess(user)
    const count = await prisma.searchProfile.count({ where: { userId: user.id } })
    if (count >= MAX_PROFILES_PER_USER) {
      throw new BadRequestException(`You can have up to ${MAX_PROFILES_PER_USER} search profiles.`)
    }
    return prisma.searchProfile.create({
      data: {
        userId: user.id,
        name: dto.name.trim(),
        summary: dto.summary?.trim() || null,
        keywords: cleanList(dto.keywords, 10),
        subreddits: normalizeTerms(dto.subreddits),
        exclusions: cleanList(dto.exclusions, 20, 50),
        platforms: [...new Set(dto.platforms)],
        active: dto.active ?? true,
      },
    })
  }

  async update(user: LeadFinderUser, id: string, dto: UpdateSearchProfileDto) {
    await this.get(user, id)
    return prisma.searchProfile.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.summary !== undefined ? { summary: dto.summary.trim() || null } : {}),
        ...(dto.keywords !== undefined ? { keywords: cleanList(dto.keywords, 10) } : {}),
        ...(dto.subreddits !== undefined ? { subreddits: normalizeTerms(dto.subreddits) } : {}),
        ...(dto.exclusions !== undefined ? { exclusions: cleanList(dto.exclusions, 20, 50) } : {}),
        ...(dto.platforms !== undefined ? { platforms: [...new Set(dto.platforms)] } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
      },
    })
  }

  async remove(user: LeadFinderUser, id: string) {
    await this.get(user, id)
    await prisma.searchProfile.delete({ where: { id } })
    return { deleted: true }
  }

  /** The same data the Website Analysis page shows: the user's keywords and the matching summary. */
  private async loadWebsiteAnalysis(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { watcherKeywords: true, watcherSource: true, watcherWebsite: true, website: true },
    })
    if (!user) throw new NotFoundException('User not found')

    const website = user.watcherWebsite ?? toOrigin(user.website ?? '')
    const [snapshot, described] = await Promise.all([
      website
        ? prisma.websiteSnapshot.findUnique({
            where: { userId_url: { userId, url: website } },
            select: { summary: true, keywords: true },
          })
        : null,
      prisma.businessDescription.findUnique({ where: { userId }, select: { summary: true, keywords: true } }),
    ])

    const useDescription = user.watcherSource === 'DESCRIPTION' || (!snapshot && !!described)
    const saved = useDescription ? described : snapshot
    const keywords =
      readKeywords(user.watcherKeywords, USER_KEYWORD_MAX) ?? readKeywords(saved?.keywords, USER_KEYWORD_MAX)
    if (!keywords) return null
    return {
      source: (useDescription ? 'DESCRIPTION' : 'WEBSITE') as 'WEBSITE' | 'DESCRIPTION',
      summary: saved?.summary ?? null,
      keywords,
    }
  }

  private async suggestSearch(
    summary: string | null,
    serviceKeywords: string[],
  ): Promise<SearchSuggestions> {
    const prompt = `You help a business find people on Reddit, Facebook, LinkedIn and X who want to hire or buy what it offers.

Business summary: ${summary ?? '(none)'}
What it offers (service keywords): ${serviceKeywords.join('; ')}

Return ONLY a JSON object:
{
  "name": "short profile name, e.g. \\"Web development leads\\"",
  "keywords": ["4-6 short search phrases a BUYER would write, e.g. \\"hiring web developer\\", \\"need a website built\\", \\"looking for seo agency\\""],
  "subreddits": ["4-6 real, active subreddit names (no r/ prefix) where people post requests to hire this kind of work, e.g. forhire, smallbusiness"],
  "facebookPhrases": {${serviceKeywords.map((k) => `${JSON.stringify(k)}: "<facebook phrase>"`).join(', ')}},
  "exclusions": ["3-6 specific phrases that only appear in posts to skip (people selling their own services or looking for a job), e.g. \\"[for hire]\\", \\"looking for work\\", \\"open to work\\". Never common single words like \\"free\\" or \\"cheap\\", which also appear in real buyers' posts"]
}
Rules: phrases in plain lowercase English, each 2-4 words: Reddit only finds posts containing every word, so long sentences find nothing. Never include the business's own name.
facebookPhrases: keep every key exactly as given and write its phrase: what a BUYER of that exact keyword types in a Facebook post, 3-7 words in total, naming the one person or thing they want in everyday words. The first words depend on the keyword:
- Local, home or personal services, done in person at the customer's home or nearby (cleaning, flooring, plumbing, gardening, beauty, photography, personal training, repairs): "can anyone recommend a ...", naming who does the work (e.g. "can anyone recommend a cleaner", "can anyone recommend a flooring installer").
- Everything else (online, business or professional services, software, courses, products, funding): "looking for ...". For a service, name who does the work (e.g. "looking for a web developer", "looking for an seo expert", "looking for a digital marketer"); otherwise name the thing (e.g. "looking for a pmp course", "looking for seed funding").
Never use "services", "agency", "company", "clients" or "hiring" in them: those find sellers.`

    let raw: string
    try {
      const completion = await deepseek.chat.completions.create({
        model: CHAT_MODEL,
        messages: [{ role: 'user', content: prompt }],
        response_format: { type: 'json_object' },
        temperature: 0,
        max_tokens: 900,
      })
      this.aiUsageLogService.logText({
        userId: null,
        provider: 'DEEPSEEK',
        model: CHAT_MODEL,
        operation: 'TEXT_GENERATION',
        promptTokens: completion.usage?.prompt_tokens ?? 0,
        completionTokens: completion.usage?.completion_tokens ?? 0,
        metadata: { step: 'lead_finder_profile_suggestions' },
      })
      raw = completion.choices[0]?.message?.content ?? ''
    } catch (error: any) {
      void this.monitoring.recordServiceError('deepseek', error)
      // Provider details stay in the server log; the user gets a plain message.
      this.logger.error(`DeepSeek profile suggestions failed: ${error?.message ?? error}`)
      throw new BadGatewayException("Couldn't build suggestions right now. Fill in the profile by hand or try again later.")
    }

    let data: any = null
    try {
      data = JSON.parse(raw)
    } catch {
      this.logger.warn(`DeepSeek returned unusable profile suggestions: ${raw.slice(0, 200)}`)
    }
    const keywords = cleanList(Array.isArray(data?.keywords) ? data.keywords : [], 6, 60).map((k) => k.toLowerCase())
    return {
      suggestedName: typeof data?.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 80) : 'My leads',
      // If the AI gave nothing usable, fall back to the user's own keywords.
      keywords: keywords.length ? keywords : serviceKeywords.slice(0, 6),
      facebookPhrases: buyerPhrasesFor(serviceKeywords, serviceKeywords.map((k) => data?.facebookPhrases?.[k])),
      subreddits: normalizeTerms(Array.isArray(data?.subreddits) ? data.subreddits.map(String) : [])
        .filter((s) => SUBREDDIT_NAME.test(s))
        .slice(0, 6),
      exclusions: cleanList(Array.isArray(data?.exclusions) ? data.exclusions : [], 6, 50)
        .map((e) => e.toLowerCase())
        .filter((e) => !TOO_BROAD_EXCLUSIONS.has(e)),
    }
  }

  private async readCache(key: string): Promise<SearchSuggestions | null> {
    try {
      const value = await this.redisService.getClient().get(key)
      return value ? (JSON.parse(String(value)) as SearchSuggestions) : null
    } catch {
      return null
    }
  }

  private async writeCache(key: string, value: SearchSuggestions) {
    try {
      await this.redisService.getClient().set(key, JSON.stringify(value), { EX: SUGGESTION_CACHE_SECONDS })
    } catch (err) {
      this.logger.warn(`Suggestion cache unavailable: ${(err as Error).message}`)
    }
  }
}

/**
 * One buyer phrase per keyword, same order (Facebook, LinkedIn and X). A missing or unusable AI phrase
 * falls back to "looking for <keyword>" (or the keyword itself when it
 * already reads like a request), so every keyword is still searched as a buyer.
 * Compared on Facebook for 8 marketing, web and AI keywords (13 Dec 2026, about
 * 80 posts each): "looking for <person>" found 6 buyers; "can anyone recommend"
 * and "i need someone to" found 2. Local services (cleaner, flooring) keep "can
 * anyone recommend": that is how most of their buyers write.
 */
export function buyerPhrasesFor(keywords: string[], aiPhrases: unknown[] = []): string[] {
  return keywords.map((keyword, i) => {
    const phrase = typeof aiPhrases[i] === 'string' ? String(aiPhrases[i]).trim().toLowerCase().replace(/\s+/g, ' ') : ''
    const words = phrase.split(' ').length
    return phrase && phrase.length <= 60 && words >= 2 && words <= 8 ? phrase : fallbackPhrase(keyword)
  })
}

function fallbackPhrase(keyword: string): string {
  const text = keyword.trim().toLowerCase()
  return /^(looking for|need|i need|hire|hiring|build|recommend|want)\b/.test(text) ? text : `looking for ${text}`
}
