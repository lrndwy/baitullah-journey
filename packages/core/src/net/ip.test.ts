import { describe, expect, it } from 'vitest'
import { normalizeIpAddress } from './ip'

describe('normalizeIpAddress', () => {
  it('unwraps an IPv4-mapped IPv6 address', () => {
    expect(normalizeIpAddress('::ffff:192.168.117.1')).toBe('192.168.117.1')
    expect(normalizeIpAddress('::ffff:127.0.0.1')).toBe('127.0.0.1')
  })

  it('rewrites IPv6 loopback as its IPv4 equivalent', () => {
    expect(normalizeIpAddress('::1')).toBe('127.0.0.1')
  })

  it('leaves a plain IPv4 address alone', () => {
    expect(normalizeIpAddress('203.0.113.7')).toBe('203.0.113.7')
  })

  it('leaves a genuine IPv6 address alone rather than inventing an IPv4', () => {
    expect(normalizeIpAddress('2001:db8::1')).toBe('2001:db8::1')
    expect(normalizeIpAddress('fe80::1')).toBe('fe80::1')
    expect(normalizeIpAddress('::ffff:not-an-address')).toBe('::ffff:not-an-address')
  })

  it('passes null and undefined through unchanged', () => {
    expect(normalizeIpAddress(null)).toBeNull()
    expect(normalizeIpAddress(undefined)).toBeUndefined()
  })
})
