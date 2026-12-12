import { describe, expect, it } from 'vitest'
import {
  databaseSslOptions,
  describeDatabaseTls,
  describeSslMode,
  loadDatabaseSsl,
} from './tls'

describe('databaseSslOptions', () => {
  it('returns false for disable, so node-postgres sends plaintext', () => {
    expect(databaseSslOptions({ mode: 'disable' })).toBe(false)
  })

  it('encrypts without verifying for require', () => {
    const ssl = databaseSslOptions({ mode: 'require' })

    expect(ssl).not.toBe(false)
    expect(ssl && ssl.rejectUnauthorized).toBe(false)
    expect(ssl && ssl.minVersion).toBe('TLSv1.2')
  })

  it.each(['verify-ca', 'verify-full'] as const)('verifies the server for %s', (mode) => {
    const ssl = databaseSslOptions({ mode, ca: 'PEM-CA' })

    expect(ssl).not.toBe(false)
    expect(ssl && ssl.rejectUnauthorized).toBe(true)
    expect(ssl && ssl.ca).toBe('PEM-CA')
  })

  it('carries a client certificate when mutual TLS is configured', () => {
    const ssl = databaseSslOptions({
      mode: 'verify-full',
      ca: 'PEM-CA',
      cert: 'PEM-CERT',
      key: 'PEM-KEY',
    })

    expect(ssl && ssl.cert).toBe('PEM-CERT')
    expect(ssl && ssl.key).toBe('PEM-KEY')
  })

  it('never emits an undefined field, which node would treat as unset', () => {
    const ssl = databaseSslOptions({ mode: 'verify-full', ca: 'PEM-CA' })

    expect(ssl).not.toBe(false)
    expect(Object.values(ssl as object)).not.toContain(undefined)
  })
})

describe('loadDatabaseSsl', () => {
  it('refuses verify modes without a CA, instead of silently trusting everything', () => {
    expect(() => loadDatabaseSsl({ mode: 'verify-full' })).toThrowError(/DATABASE_SSL_CA_FILE/)
    expect(() => loadDatabaseSsl({ mode: 'verify-ca' })).toThrowError(/DATABASE_SSL_CA_FILE/)
  })

  it('does not require a CA for require, which does not verify anyway', () => {
    const ssl = loadDatabaseSsl({ mode: 'require' })

    expect(ssl).not.toBe(false)
    expect(ssl && ssl.rejectUnauthorized).toBe(false)
  })

  it('reads the CA file from disk', () => {
    const caFile = new URL('../../test-fixtures/ca.pem', import.meta.url).pathname
    const ssl = loadDatabaseSsl({ mode: 'verify-full', caFile })

    expect(ssl).not.toBe(false)
    expect(ssl && String(ssl.ca)).toContain('BEGIN CERTIFICATE')
  })
})

describe('describeSslMode', () => {
  it('states whether the certificate is verified, not just whether TLS is on', () => {
    expect(describeSslMode('disable')).toContain('plaintext')
    expect(describeSslMode('require')).toContain('NOT verified')
    expect(describeSslMode('verify-full')).toContain('hostname verified')
  })
})

describe('describeDatabaseTls', () => {
  const caFile = new URL('../../test-fixtures/ca.pem', import.meta.url).pathname

  it('reports the mode and its guarantee with no CA configured', () => {
    expect(describeDatabaseTls({ mode: 'disable' })).toEqual({
      mode: 'disable',
      guarantee: 'plaintext (no TLS)',
    })
  })

  it('fingerprints the pinned CA in the form openssl prints', () => {
    const summary = describeDatabaseTls({ mode: 'verify-full', caFile })

    expect(summary.caFile).toBe(caFile)
    // The comparison an operator makes against `openssl x509 -fingerprint`:
    // same separator, same case, so the two can be read side by side.
    expect(summary.caFingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })

  it('never throws on an unreadable CA, because it only describes', () => {
    const summary = describeDatabaseTls({ mode: 'verify-full', caFile: '/nonexistent/ca.pem' })

    expect(summary.caFile).toBe('/nonexistent/ca.pem')
    expect(summary.caFingerprint).toBeUndefined()
  })
})