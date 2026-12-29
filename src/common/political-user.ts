/**
 * POLITICAL_USER: an account that sees only the public opinion module.
 * AuthGuard refuses every other signed-in route for it (403).
 */
export const POLITICAL_USER = 'POLITICAL_USER'

/** Signed-in routes a political user may use: Public Opinion, plus their own login and profile. */
const ALLOWED: { method?: string; path: RegExp }[] = [
  { path: /^\/api\/public-opinion(\/|$)/ },
  { path: /^\/api\/auth(\/|$)/ },
  { method: 'GET', path: /^\/api\/users\/me$/ },
  { method: 'PATCH', path: /^\/api\/users\/password$/ },
]

export function politicalUserMayOpen(method: string, url: string): boolean {
  const path = url.split('?')[0].replace(/\/+$/, '')
  return ALLOWED.some((rule) => (!rule.method || rule.method === method.toUpperCase()) && rule.path.test(path))
}
