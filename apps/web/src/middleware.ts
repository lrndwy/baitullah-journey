import { NextResponse, type NextRequest } from 'next/server'

/**
 * Security headers for the only public surface in the deployment.
 *
 * `helmet()` covers the API, but since the browser stopped talking to it
 * directly (see `app/api/[...path]`), nothing was setting headers on the pages
 * users actually load. This is that gap.
 *
 * The CSP is nonce-based rather than `'unsafe-inline'`, because the point is to
 * contain injected markup: `settings.aboutHtml` is rendered as HTML on `/profil`,
 * and it is sanitised on write — but a sanitiser bug, or a future field rendered
 * the same way, should not be able to execute script. Next.js reads the
 * `Content-Security-Policy` header off the *request* and applies the nonce to its
 * own bootstrap and chunk scripts, which is why the header is set in both places.
 *
 * `strict-dynamic` lets those nonced scripts load the rest of the chunks without
 * enumerating them, and makes the host allow-list in `script-src` irrelevant for
 * modern browsers — an injected `<script src>` without the nonce does not run.
 */

/** A fresh nonce per request; base64 because that is what CSP requires. */
function createNonce(): string {
  return btoa(crypto.randomUUID())
}

function contentSecurityPolicy(nonce: string, isProduction: boolean): string {
  const directives = [
    "default-src 'self'",
    // `strict-dynamic` is what makes this survivable with Next's chunk loading.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    // Radix and React set style attributes, which a nonce cannot cover.
    "style-src 'self' 'unsafe-inline'",
    // Uploaded media is served from the object store, whose host is configured
    // per deployment; images are the one resource where a broad allow-list is
    // still meaningful, because an image cannot run script.
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    // The browser only ever calls its own origin — that is the whole point of
    // the proxy.
    "connect-src 'self'",
    "media-src 'self' https:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(isProduction ? ['upgrade-insecure-requests'] : []),
  ]

  return directives.join('; ')
}

export function middleware(request: NextRequest): NextResponse {
  const nonce = createNonce()
  const isProduction = process.env.NODE_ENV === 'production'
  const csp = contentSecurityPolicy(nonce, isProduction)

  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-nonce', nonce)
  // Next reads this to stamp its inline scripts with the nonce.
  requestHeaders.set('content-security-policy', csp)

  const response = NextResponse.next({ request: { headers: requestHeaders } })

  response.headers.set('content-security-policy', csp)
  response.headers.set('x-content-type-options', 'nosniff')
  response.headers.set('x-frame-options', 'DENY')
  response.headers.set('referrer-policy', 'strict-origin-when-cross-origin')
  response.headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()')
  response.headers.set('cross-origin-opener-policy', 'same-origin')

  // Only over TLS: a browser that receives HSTS on plain HTTP would pin the
  // development origin and refuse to load it again.
  if (isProduction) {
    response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains')
  }

  return response
}

export const config = {
  /**
   * Everything except the static asset pipeline, which is immutable and would
   * only pay the middleware cost. `/api` is included on purpose: those responses
   * pass through this app and get the same `nosniff` treatment.
   */
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
