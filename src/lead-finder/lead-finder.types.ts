import { LeadClassification, LeadPlatform, LeadSentiment } from '@prisma/client'

/** A post as returned by a platform source, before AI classification. */
export interface FetchedPost {
  platform: LeadPlatform
  externalId: string
  source: string | null
  title: string | null
  body: string
  author: string | null
  /** Poster's profile photo, when the platform returns one */
  authorAvatar: string | null
  /** Poster's public profile page */
  authorUrl: string | null
  /** First image attached to the post */
  imageUrl: string | null
  url: string
  postedAt: Date | null
  platformScore: number
  commentCount: number
}

export interface PostClassification {
  classification: LeadClassification
  intentScore: number
  sentiment: LeadSentiment
  sentimentReason: string | null
  summary: string | null
  need: string | null
  /** Where the poster is, as the AI read it (null = no clue) */
  placeCity: string | null
  placeState: string | null
  placeCountry: string | null
  /** The author asks for the thing itself, not only for advice or a comparison */
  directRequest: boolean
  /** The AI thinks the post is spam or a scam, not a real buyer */
  aiSpam: boolean
}

/** Classification of the post itself plus its relevance to the search topic. */
export interface PostAnalysis extends PostClassification {
  relevance: number
}

/** BullMQ job data for one fetch of one normalized query. */
export interface LeadFetchJobData {
  queryKey: string
  platform: LeadPlatform
  keywords: string[]
  subreddits: string[]
  /** What the seller offers, to score relevance against. Defaults to `keywords`. */
  topicKeywords?: string[]
  /** Location-aware search: an extra Reddit run in these subreddits */
  localSubreddits?: string[]
  /** Location-aware search: Facebook and LinkedIn phrases with the place name, searched first */
  localFacebookQueries?: string[]
  /** Location-aware search: the place name, searched on X together with the first phrases */
  localPlace?: string | null
  lockToken: string
}

export interface LeadFetchJobResult {
  fetched: number
  newPosts: number
  classified: number
  genuineLeads: number
  /** New posts the AI couldn't classify this time (retried on the next fetch) */
  unclassified: number
}

const ALL_PLATFORMS: LeadPlatform[] = ['REDDIT', 'FACEBOOK', 'LINKEDIN', 'X']

/**
 * Platforms the automatic profiles search. LEAD_FINDER_PLATFORMS (e.g.
 * "REDDIT,FACEBOOK") switches some off; each profile follows at its next search.
 */
export function enabledPlatforms(): LeadPlatform[] {
  const wanted = (process.env.LEAD_FINDER_PLATFORMS ?? '').split(',').map((p) => p.trim().toUpperCase())
  const enabled = ALL_PLATFORMS.filter((p) => wanted.includes(p))
  return enabled.length ? enabled : ALL_PLATFORMS
}

/**
 * The order platforms are searched in, cheapest first, after our own saved
 * buyers. A step runs only while the user still has places left today, so the paid platforms (Facebook costs the
 * most) are searched only when the cheaper ones didn't find enough buyers.
 */
export const SEARCH_STEPS: LeadPlatform[][] = [['REDDIT', 'X'], ['LINKEDIN'], ['FACEBOOK']]

export const leadFinderConfig = () => ({
  /** One fetch job per search in this time (12 hours) */
  freshMinutes: Number(process.env.LEAD_FINDER_FRESH_MINUTES ?? 720),
  /** "Get leads" uses a same search's posts again when fetched this recently (less than the 6 hours between a user's searches) */
  reuseMinutes: 300,
  /** A search answered from saved posts takes this long (random between the two), like a real one */
  cachedWaitMinSeconds: Number(process.env.LEAD_FINDER_CACHED_WAIT_MIN_SECONDS ?? 20),
  cachedWaitMaxSeconds: Number(process.env.LEAD_FINDER_CACHED_WAIT_MAX_SECONDS ?? 30),
  /** Most new leads a user gets a day (9 AM to 9 AM IST), all searches together (admins: no limit) */
  maxNewLeads: Number(process.env.LEAD_FINDER_MAX_NEW_LEADS ?? 10),
  minScore: Number(process.env.LEAD_FINDER_MIN_SCORE ?? 50),
  minRelevance: Number(process.env.LEAD_FINDER_MIN_RELEVANCE ?? 50),
  /** Top up a user with weaker genuine leads until they have this many open leads */
  minLeads: Number(process.env.LEAD_FINDER_MIN_LEADS ?? 5),
  /** Weakest relevance a top-up lead may have, so unrelated posts never fill in */
  fillMinRelevance: Number(process.env.LEAD_FINDER_FILL_MIN_RELEVANCE ?? 20),
  /** Most saved buyers scored per platform in one search (newest first); each is scored once per kind of business */
  savedLeadsChecked: 75,
  redditLimit: Number(process.env.LEAD_FINDER_REDDIT_LIMIT ?? 100),
  /** Posts from the extra local-subreddit run (location-aware search) */
  redditLocalLimit: Number(process.env.LEAD_FINDER_REDDIT_LOCAL_LIMIT ?? 50),
  facebookLimit: Number(process.env.LEAD_FINDER_FACEBOOK_LIMIT ?? 10),
  /** Facebook phrases per search, place-name ones included (each is a paid run); the rest are searched in the next runs (rotation). Fixed in code, not set by env. */
  facebookQueries: 3,
  /** Posts per LinkedIn phrase (the actor's minimum is 10) */
  linkedinLimit: Number(process.env.LEAD_FINDER_LINKEDIN_LIMIT ?? 10),
  /** LinkedIn phrases per search, place-name ones included. LinkedIn costs the most per post. Fixed in code, not set by env. */
  linkedinQueries: 4,
  /** Posts per X search, which covers up to 4 phrases (the actor's minimum is 20) */
  xLimit: Number(process.env.LEAD_FINDER_X_LIMIT ?? 30),
  /** X phrases per search: more, because exact wording finds few posts and they are cheap. Fixed in code, not set by env. */
  xQueries: 8,
  userFetchesPerMin: Number(process.env.LEAD_FINDER_USER_FETCHES_PER_MIN ?? 4),
  /** Most Apify runs per platform per hour (safety limit against high bills). Fixed in code, not set by env. */
  apifyCallsPerHour: 100,
  /** AI replies one user may ask for per minute (each one is an AI call) */
  repliesPerMin: Number(process.env.LEAD_FINDER_REPLIES_PER_MIN ?? 6),
  /** Leads whose post is older than this are marked stale in the UI */
  staleDays: 7,
  retentionDays: 90,
})
