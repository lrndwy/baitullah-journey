import { NextResponse, type NextRequest } from 'next/server'
import { internalApiUrl } from '@/lib/runtime-config'

/**
 * The single door to the API.
 *
 * The API has no public route or published port: the only way in is through
 * this handler, which runs inside the web server and dials the API over the
 * compose network. That is what makes "reachable only through the frontend" a
 * property of the deployment rather than a claim in a document.
 *
 * Three things this has to get right, in order of how badly they break when
 * they are wrong:
 *
 *   1. `set-cookie` is forwarded as separate headers. The refresh token is an
 *      httpOnly cookie scoped to `/api/auth`; merging the cookies into one
 *      comma-joined header would corrupt them and silently sign users out.
 *   2. The body is decompressed before it leaves. `fetch` strips
 *      `content-encoding` on its own, so forwarding the API's `gzip` header
 *      would tell the browser to inflate plain bytes.
 *   3. The client address is preserved. The API keys rate limits and the audit
 *      trail on `request.ip`; behind a proxy that address is the web container
 *      unless the original is forwarded, which would make every anonymous
 *      request look like one shared client.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Methods that never carry a request body. */
const BODYLESS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Headers that describe a single hop and must not be relayed. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
])

async function proxy(request: NextRequest, path: string[]): Promise<Response> {
  const url = new URL(`${internalApiUrl().replace(/\/$/, '')}/api/${path.join('/')}`)
  url.search = request.nextUrl.search

  const headers = new Headers()
  for (const [key, value] of request.headers) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    // The proxy decides the encoding it can safely relay; forwarding the
    // browser's `accept-encoding` would ask the API for a body this handler
    // then has to undo.
    if (key.toLowerCase() === 'accept-encoding') continue
    if (key.toLowerCase() === 'host') continue
    headers.set(key, value)
  }
  headers.set('accept-encoding', 'identity')

  // The address chain the edge recorded. Forwarded as received rather than
  // flattened: the API trusts a fixed number of hops, so the rightmost entry —
  // the one the edge appended — is the client, and anything a client prepends
  // is ignored instead of believed.
  //
  // Next 16 no longer exposes the socket address here, so when there is no
  // header the address is left unset and the API falls back to the connection's
  // own peer — the web container. That is why the composed stacks set
  // `TRUST_PROXY=1`: behind Dokploy's Traefik the header is always present.
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (forwardedFor) headers.set('x-forwarded-for', forwardedFor)
  headers.set('x-forwarded-host', request.headers.get('host') ?? request.nextUrl.host)
  headers.set('x-forwarded-proto', request.nextUrl.protocol.replace(':', ''))

  const upstream = await fetch(url, {
    method: request.method,
    headers,
    body: BODYLESS.has(request.method) ? undefined : await request.arrayBuffer(),
    // A cached response here would serve one user's data to the next.
    cache: 'no-store',
    redirect: 'manual',
  })

  const responseHeaders = new Headers()
  for (const [key, value] of upstream.headers) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    // `fetch` already decoded the body, and its length changed.
    if (lower === 'content-encoding' || lower === 'content-length') continue
    // Cookies are multi-value; adding them through the iterator would merge
    // them with commas.
    if (lower === 'set-cookie') continue
    responseHeaders.set(key, value)
  }
  for (const cookie of upstream.headers.getSetCookie()) {
    responseHeaders.append('set-cookie', cookie)
  }

  return new NextResponse(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

async function handle(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params
  try {
    return await proxy(request, path)
  } catch (cause) {
    // The API being unreachable is a gateway problem, not a 500 on the web
    // app: saying so keeps the site up and points the operator at the right
    // container.
    return NextResponse.json(
      {
        error: {
          code: 'api_unreachable',
          message: 'The API could not be reached from the web server.',
          details: cause instanceof Error ? cause.message : String(cause),
        },
      },
      { status: 502 },
    )
  }
}

export const GET = handle
export const POST = handle
export const PUT = handle
export const PATCH = handle
export const DELETE = handle
export const HEAD = handle
export const OPTIONS = handle
