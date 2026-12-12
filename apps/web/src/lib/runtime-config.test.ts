import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The API has no public address: the only route in is the proxy in
 * `app/api/[...path]`, which dials `internalApiUrl()` from inside the web
 * server. Getting this wrong is silent — server-side reads go nowhere and the
 * page renders its fallbacks — so the resolution is asserted rather than
 * assumed.
 *
 * `process.env` is read at call time rather than captured in a module constant,
 * so the module is re-imported for each case with the environment in place.
 */
async function load(env: Record<string, string | undefined>) {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return import('./runtime-config')
}

const MANAGED = ['API_INTERNAL_URL', 'API_PUBLIC_URL', 'NEXT_PUBLIC_API_URL']

afterEach(() => {
  for (const key of MANAGED) delete process.env[key]
  vi.resetModules()
})

describe('internalApiUrl', () => {
  it('uses the compose service name the web container dials', async () => {
    const { internalApiUrl } = await load({ API_INTERNAL_URL: 'http://api:3000' })

    expect(internalApiUrl()).toBe('http://api:3000')
  })

  it('falls back to localhost for a container started with no configuration', async () => {
    const { internalApiUrl } = await load({ API_INTERNAL_URL: undefined })

    expect(internalApiUrl()).toBe('http://localhost:3000')
  })

  it('ignores the old browser-facing variables, which no longer exist', async () => {
    // `API_PUBLIC_URL` pointed the browser straight at the API, which is the
    // deployment this proxy exists to remove. Honouring it would quietly
    // reintroduce a second, unproxied path.
    const { internalApiUrl } = await load({
      API_PUBLIC_URL: 'https://api.example.com',
      NEXT_PUBLIC_API_URL: 'https://api.example.com',
      API_INTERNAL_URL: undefined,
    })

    expect(internalApiUrl()).toBe('http://localhost:3000')
  })
})
