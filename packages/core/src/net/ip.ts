/**
 * Presents an address captured from a socket in the form an operator reads.
 *
 * Node reports whichever family the client negotiated, so on a dual-stack
 * listener an IPv4 request arrives as the IPv4-mapped IPv6 form
 * `::ffff:a.b.c.d`, and loopback arrives as `::1`. Both are rendered as their
 * IPv4 equivalent. A genuine IPv6 address is left untouched — inventing an
 * IPv4 for it would be wrong rather than tidy.
 */
const IPV4_MAPPED_PREFIX = '::ffff:'
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/

export function normalizeIpAddress(ip: string | null | undefined): string | null | undefined {
  if (!ip) return ip

  if (ip.startsWith(IPV4_MAPPED_PREFIX)) {
    const mapped = ip.slice(IPV4_MAPPED_PREFIX.length)
    return IPV4_PATTERN.test(mapped) ? mapped : ip
  }

  if (ip === '::1') return '127.0.0.1'

  return ip
}
