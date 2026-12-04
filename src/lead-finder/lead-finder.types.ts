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
  /** The seller's industry, as context for scoring */
  industry?: string | null
  /** Location-aware search: an extra Reddit run in these subreddits */
  localSubreddits?: string[]
  /** Location-aware search: Facebook phrases with the place name, searched first */
  localFacebookQueries?: string[]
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

export const leadFinderConfig = () => ({
  freshMinutes: Number(process.env.LEAD_FINDER_FRESH_MINUTES ?? 30),
  minScore: Number(process.env.LEAD_FINDER_MIN_SCORE ?? 50),
  minRelevance: Number(process.env.LEAD_FINDER_MIN_RELEVANCE ?? 50),
  /** Top up a user with weaker genuine leads until they have this many open leads */
  minLeads: Number(process.env.LEAD_FINDER_MIN_LEADS ?? 5),
  /** Weakest relevance a top-up lead may have, so unrelated posts never fill in */
  fillMinRelevance: Number(process.env.LEAD_FINDER_FILL_MIN_RELEVANCE ?? 20),
  redditLimit: Number(process.env.LEAD_FINDER_REDDIT_LIMIT ?? 100),
  /** Posts from the extra local-subreddit run (location-aware search) */
  redditLocalLimit: Number(process.env.LEAD_FINDER_REDDIT_LOCAL_LIMIT ?? 50),
  facebookLimit: Number(process.env.LEAD_FINDER_FACEBOOK_LIMIT ?? 10),
  facebookQueries: Number(process.env.LEAD_FINDER_FACEBOOK_QUERIES ?? 2),
  userFetchesPerMin: Number(process.env.LEAD_FINDER_USER_FETCHES_PER_MIN ?? 4),
  apifyCallsPerHour: Number(process.env.LEAD_FINDER_APIFY_CALLS_PER_HOUR ?? 30),
  /** AI replies one user may ask for per minute (each one is an AI call) */
  repliesPerMin: Number(process.env.LEAD_FINDER_REPLIES_PER_MIN ?? 6),
  /** Leads whose post is older than this are marked stale in the UI */
  staleDays: 7,
  retentionDays: 90,
})
