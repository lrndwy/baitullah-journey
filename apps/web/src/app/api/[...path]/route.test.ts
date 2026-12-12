import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET, POST } from './route'

/**
 * The proxy is the only route into the API, so the details here are the
 * deployment's security and correctness properties, not preferences:
 *
 *   - a dropped `set-cookie` signs every user out on reload;
 *   - a relayed `content-encoding` turns every response into a decode error;
 *   - a cached response serves one user's data to the next;
 *   - an unreachable API must not look like a web-app crash.
 */

const originalFetch = globalThis.fetch

function upstream(response: Response) {
  const calls: { url: string; init: RequestInit }[] = []
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return response
  })
  vi.stubGlobal('fetch', spy)
  return calls
}

/** Only the fields the cases need; a full DOM `RequestInit` does not typecheck. */
interface CallOptions {
  headers?: Record<string, string>
  body?: string
}

function callWith(url: string, method: 'GET' | 'POST', options: CallOptions = {}) {
  const request = new NextRequest(url, { method, ...options })
  return { request, context: { params: Promise.resolve({ path: [] as string[] }) } }
}

const settings = { params: Promise.resolve({ path: ['settings'] }) }

beforeEach(() => {
  process.env.API_INTERNAL_URL = 'http://api:3000'
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.unstubAllGlobals()
  delete process.env.API_INTERNAL_URL
})

describe('the /api proxy', () => {
  it('dials the internal API, keeping the path and the query string', async () => {
    const calls = upstream(Response.json({ ok: true }))
    const { request } = callWith(
      'http://web.test/api/public/packages?limit=2&page=3',
      'GET',
    )

    await GET(request, { params: Promise.resolve({ path: ['public', 'packages'] }) })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://api:3000/api/public/packages?limit=2&page=3')
  })

  it('relays each set-cookie separately, because the refresh token depends on it', async () => {
    const headers = new Headers()
    headers.append('set-cookie', 'app_refresh=abc; Path=/api/auth; HttpOnly; SameSite=Lax')
    headers.append('set-cookie', 'other=def; Path=/; HttpOnly')
    upstream(new Response('{}', { status: 200, headers }))

    const { request } = callWith('http://web.test/api/auth/login', 'POST')
    const response = await POST(request, { params: Promise.resolve({ path: ['auth', 'login'] }) })

    // Two headers, not one comma-joined value: browsers split on commas inside
    // Expires, so a merged header would corrupt the cookie.
    expect(response.headers.getSetCookie()).toEqual([
      'app_refresh=abc; Path=/api/auth; HttpOnly; SameSite=Lax',
      'other=def; Path=/; HttpOnly',
    ])
  })

  it('drops content-encoding and content-length, which the decoded body invalidates', async () => {
    upstream(
      new Response('{"ok":true}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': '13',
        },
      }),
    )

    const { request } = callWith('http://web.test/api/settings', 'GET')
    const response = await GET(request, settings)

    expect(response.headers.get('content-encoding')).toBeNull()
    expect(response.headers.get('content-length')).toBeNull()
    expect(response.headers.get('content-type')).toBe('application/json')
  })

  it('asks the API for an uncompressed body rather than undoing one', async () => {
    const calls = upstream(Response.json({}))
    const { request } = callWith('http://web.test/api/settings', 'GET', {
      headers: { 'accept-encoding': 'gzip, br' },
    })

    await GET(request, settings)

    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('accept-encoding')).toBe('identity')
  })

  it('forwards the client address so rate limits key on the visitor, not the proxy', async () => {
    const calls = upstream(Response.json({}))
    const { request } = callWith('http://web.test/api/settings', 'GET', {
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    })

    await GET(request, settings)

    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('x-forwarded-for')).toBe('203.0.113.9, 10.0.0.1')
  })

  it('sends no body for a request that cannot have one', async () => {
    const calls = upstream(Response.json({}))
    const { request } = callWith('http://web.test/api/settings', 'GET')

    await GET(request, settings)

    expect(calls[0]!.init.body).toBeUndefined()
  })

  it('passes the request body through for a write', async () => {
    const calls = upstream(Response.json({ ok: true }))
    const { request } = callWith('http://web.test/api/auth/login', 'POST', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.c', password: 'x' }),
    })

    await POST(request, { params: Promise.resolve({ path: ['auth', 'login'] }) })

    const sent = calls[0]!.init.body as ArrayBuffer
    expect(new TextDecoder().decode(sent)).toBe('{"email":"a@b.c","password":"x"}')
  })

  it('never asks for a cached response, which would cross users', async () => {
    const calls = upstream(Response.json({}))
    const { request } = callWith('http://web.test/api/users', 'GET')

    await GET(request, { params: Promise.resolve({ path: ['users'] }) })

    expect(calls[0]!.init.cache).toBe('no-store')
  })

  it('answers 502, not 500, when the API cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))),
    )
    const { request } = callWith('http://web.test/api/settings', 'GET')

    const response = await GET(request, settings)

    expect(response.status).toBe(502)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('api_unreachable')
  })
})
