import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // No API origin is inlined: the browser calls this app's own `/api/*`, which
  // the route handler in `src/app/api/[...path]` forwards to the internal API.
  // Nothing about the API belongs in the client bundle.
  //
  // The stack in use is nobody's business; `src/middleware.ts` sets the headers
  // that matter, and this one only removes a free fingerprint.
  poweredByHeader: false,
}

export default nextConfig
