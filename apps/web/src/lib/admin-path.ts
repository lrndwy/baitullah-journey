/**
 * The admin area lives behind a per-session secret path instead of the
 * guessable `/admin`. The path is generated on the client right after a
 * successful sign-in and kept in `sessionStorage`, so it never reaches the
 * server, never appears in a build, and dies with the tab.
 *
 * This is obscurity, not authorization — every admin API call is still guarded
 * by the session cookie and the permission checks. It only removes the front
 * door's street address.
 */
const STORAGE_KEY = 'baitullah.admin-path'

/** Twelve lowercase base36 characters: long enough to be unguessable, short enough to type. */
const TOKEN_RE = /^[a-z0-9]{12}$/

function readToken(): string | null {
  if (typeof window === 'undefined') return null
  const token = window.sessionStorage.getItem(STORAGE_KEY)
  return token && TOKEN_RE.test(token) ? token : null
}

/**
 * Returns the live admin base path, generating one first if needed. The only
 * caller that may generate is a signed-in flow (the login page), so an
 * anonymous visitor can never conjure a valid URL by visiting the site.
 */
export function ensureAdminPath(): string {
  const existing = readToken()
  if (existing) return `/${existing}`
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  const token = Array.from(bytes, (byte) => chars[byte % chars.length]).join('')
  window.sessionStorage.setItem(STORAGE_KEY, token)
  return `/${token}`
}

/** The stored secret path (`/{token}`), or null when this tab has none. */
export function getAdminPath(): string | null {
  const token = readToken()
  return token ? `/${token}` : null
}

export function hasAdminPath(): boolean {
  return readToken() !== null
}

/** Discards the live path — called on sign-out so the next sign-in generates a fresh one. */
export function clearAdminPath(): void {
  if (typeof window === 'undefined') return
  window.sessionStorage.removeItem(STORAGE_KEY)
}

export function isValidAdminSegment(segment: string): boolean {
  return TOKEN_RE.test(segment)
}

/**
 * Rewrites a canonical `/admin/...` path (API navigation items, hardcoded
 * links) onto the live secret path. Without a generated path it returns the
 * canonical form — callers render it only when signed in, and the shell guard
 * bounces any wrong URL to the sign-in page anyway.
 */
export function withAdminBase(path: string): string {
  const token = readToken()
  return token ? path.replace(/^\/admin(?=\/|$)/, `/${token}`) : path
}

/** Inverse of `withAdminBase`: turns the live URL back into canonical form. */
export function stripAdminBase(pathname: string): string {
  const token = readToken()
  return token && pathname.startsWith(`/${token}`)
    ? `/admin${pathname.slice(token.length + 1)}`
    : pathname
}
