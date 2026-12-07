import { describe, expect, it } from 'vitest'
import { databasePoolConfig } from './client'

const CA_FILE = new URL('../../test-fixtures/ca.pem', import.meta.url).pathname

function env(overrides: Record<string, unknown> = {}) {
  return {
    DATABASE_URL: 'postgres://user:pw@db:5432/app',
    DATABASE_POOL_MAX: 10,
    DATABASE_SSL_MODE: 'verify-full' as const,
    DATABASE_SSL_CA_FILE: CA_FILE,
    DATABASE_SSL_CERT_FILE: undefined,
    DATABASE_SSL_KEY_FILE: undefined,
    ...overrides,
  }
}

describe('databasePoolConfig', () => {
  it('carries the connection string and pool size through', () => {
    const config = databasePoolConfig(env({ DATABASE_POOL_MAX: 25 }))

    expect(config.connectionString).toBe('postgres://user:pw@db:5432/app')
    expect(config.max).toBe(25)
  })

  it('passes an ssl object, never the boolean form that skips verification', () => {
    const config = databasePoolConfig(env())

    expect(config.ssl).toBeTypeOf('object')
    expect(config.ssl).not.toBe(true)
    expect(config.ssl && config.ssl.rejectUnauthorized).toBe(true)
    expect(String(config.ssl && config.ssl.ca)).toContain('BEGIN CERTIFICATE')
  })

  it('allows plaintext only when the mode says so, and then emits ssl: false', () => {
    const config = databasePoolConfig(env({ DATABASE_SSL_MODE: 'disable', DATABASE_SSL_CA_FILE: undefined }))

    expect(config.ssl).toBe(false)
  })

  it('refuses a verifying mode with no CA rather than trusting any certificate', () => {
    expect(() => databasePoolConfig(env({ DATABASE_SSL_CA_FILE: undefined }))).toThrowError(
      /DATABASE_SSL_CA_FILE/,
    )
  })

  it('pins the protocol floor, so a downgrade to TLS 1.0 fails the handshake', () => {
    const config = databasePoolConfig(env())

    expect(config.ssl && config.ssl.minVersion).toBe('TLSv1.2')
  })
})
