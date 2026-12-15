import { LeadArea, LeadLocationMatch, Prisma, SearchProfile } from '@prisma/client'
import { prisma } from '../lib/prisma'

/**
 * Location-aware leads. The business sets where it is (country, state, city)
 * and how far it serves (`LeadArea`). Two things follow from that:
 *
 * 1. Search: an extra Reddit run in local subreddits and phrases with
 *    the place name ("web developer kolkata") on the other platforms, see `localSearchPlan`.
 * 2. Matching: the AI reads each post's place (city/state/country), which is
 *    compared with the business's place names, see `matchLocation`.
 *
 * Posts carry no GPS, so a place is only known when the post, subreddit or
 * group names it; everything else is UNKNOWN, never dropped.
 */

/** Lowercase names a post's place is compared against, from the location AI call. */
export interface PlaceNames {
  /** The city, its aliases (calcutta), neighbourhoods and nearby towns */
  nearby: string[]
  /** The state and its aliases (west bengal, wb, bengal) */
  state: string[]
  /** The country and its aliases (india, bharat) */
  country: string[]
}

export type LocationFilter = 'nearby' | 'state' | 'country' | 'unknown' | 'all'

const MATCHES_FOR_FILTER: Record<Exclude<LocationFilter, 'all'>, LeadLocationMatch[]> = {
  nearby: ['NEARBY'],
  state: ['NEARBY', 'STATE'],
  country: ['NEARBY', 'STATE', 'COUNTRY'],
  unknown: ['UNKNOWN'],
}

/** Lead matches shown for a filter; null = no filter. */
export function matchesForFilter(filter: LocationFilter | undefined): LeadLocationMatch[] | null {
  if (!filter || filter === 'all') return null
  return MATCHES_FOR_FILTER[filter]
}

/** The filter a user sees first: their own area, or everything when they serve worldwide. */
export function defaultFilterForArea(area: LeadArea): LocationFilter {
  return area === 'NEARBY' ? 'nearby' : area === 'STATE' ? 'state' : area === 'COUNTRY' ? 'country' : 'all'
}

/** "Salt Lake City, " -> "salt lake city": lowercase, no punctuation, single spaces. */
export function normalizePlace(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function readPlaceNames(value: Prisma.JsonValue | null | undefined): PlaceNames | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const list = (x: unknown) => (Array.isArray(x) ? x.map((s) => normalizePlace(String(s))).filter(Boolean) : [])
  const names = { nearby: list(v.nearby), state: list(v.state), country: list(v.country) }
  return names.nearby.length || names.state.length || names.country.length ? names : null
}

export interface PostPlace {
  placeCity: string | null
  placeState: string | null
  placeCountry: string | null
}

/**
 * Closest level at which the post's place matches the business: its city
 * (or a nearby town/neighbourhood), its state, its country. A post with a
 * place that matches none of them is OUTSIDE; a post with no place is UNKNOWN.
 */
export function matchLocation(post: PostPlace, names: PlaceNames | null): LeadLocationMatch {
  const city = normalizePlace(post.placeCity)
  const state = normalizePlace(post.placeState)
  const country = normalizePlace(post.placeCountry)
  if (!city && !state && !country) return 'UNKNOWN'
  if (!names) return 'UNKNOWN'

  if (city && names.nearby.includes(city)) return 'NEARBY'
  if (state && names.state.includes(state)) return 'STATE'
  if (country && names.country.includes(country)) return 'COUNTRY'
  // A city given without its state/country (the AI couldn't tell): only a
  // known nearby name counts, any other city is somewhere else.
  return 'OUTSIDE'
}

/** The place name searched with for the business's area. */
export function searchPlaceFor(profile: Pick<SearchProfile, 'area' | 'city' | 'state' | 'country'>): string | null {
  const pick =
    profile.area === 'NEARBY'
      ? profile.city ?? profile.state
      : profile.area === 'STATE'
        ? profile.state ?? profile.city
        : profile.area === 'COUNTRY'
          ? profile.country
          : null
  const place = pick?.trim()
  return place ? place : null
}

/** How many of the first search phrases also get a place-name version. */
const LOCAL_FACEBOOK_PHRASES = 2

export interface LocalSearchPlan {
  /** Extra Reddit run in these subreddits (empty = none) */
  subreddits: string[]
  /** Facebook and LinkedIn phrases with the place name, searched before the normal ones */
  facebookQueries: string[]
  /** The place name itself (X searches it next to the phrase) */
  place: string | null
}

export function localSearchPlan(
  profile: Pick<SearchProfile, 'area' | 'city' | 'state' | 'country' | 'keywords' | 'localSubreddits'>,
): LocalSearchPlan {
  if (profile.area === 'WORLDWIDE') return { subreddits: [], facebookQueries: [], place: null }
  const place = searchPlaceFor(profile)
  return {
    subreddits: profile.localSubreddits,
    facebookQueries: place
      ? profile.keywords.slice(0, LOCAL_FACEBOOK_PHRASES).map((k) => `${k} ${place}`.toLowerCase())
      : [],
    place,
  }
}

/**
 * Recomputes the location match of every lead of this user against the
 * profile's place names: after the user changes their location, and after
 * new leads are attached. One query per match level.
 */
export async function recomputeLocationMatches(userId: string, placeNames: Prisma.JsonValue | null): Promise<void> {
  const names = readPlaceNames(placeNames)
  const leads = await prisma.finderLead.findMany({
    where: { userId },
    select: {
      id: true,
      locationMatch: true,
      rawPost: { select: { placeCity: true, placeState: true, placeCountry: true } },
    },
  })
  const byMatch = new Map<LeadLocationMatch, string[]>()
  for (const lead of leads) {
    const match = matchLocation(lead.rawPost, names)
    if (match === lead.locationMatch) continue
    byMatch.set(match, [...(byMatch.get(match) ?? []), lead.id])
  }
  for (const [locationMatch, ids] of byMatch) {
    await prisma.finderLead.updateMany({ where: { id: { in: ids } }, data: { locationMatch } })
  }
}
