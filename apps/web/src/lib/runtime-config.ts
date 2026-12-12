/**
 * Where the Next server reaches the API.
 *
 * The API is not published: no host port, no route of its own. The only path in
 * is `app/api/[...path]/route.ts`, which runs on this server and dials the
 * service name — an address the browser cannot resolve, which is the point.
 *
 * Everything the browser does therefore uses a path on its own origin
 * (`/api/...`). There is no browser-facing API origin to configure, and
 * `NEXT_PUBLIC_API_URL` no longer exists: a value baked into the bundle at build
 * time was one more thing that could point at the wrong place.
 */
export function internalApiUrl(): string {
  return process.env.API_INTERNAL_URL ?? 'http://localhost:3000'
}
