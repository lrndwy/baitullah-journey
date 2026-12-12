import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ConnectionOptions } from 'node:tls'

/**
 * TLS for the database connection (MODUL VII — Enkripsi Koneksi Database).
 *
 * The lab shows the server side: certificates on disk, `ssl = on`, and a
 * `pg_hba.conf` rule that rejects an unencrypted connection. This module is the
 * *client* half of the same decision. A server that offers TLS is only useful if
 * the client refuses to connect without it — and refuses to accept whatever
 * certificate happens to be presented.
 *
 * Two failure modes are silent in the default configuration:
 *
 *   1. libpq's default `sslmode=prefer` falls back to plaintext when the TLS
 *      handshake cannot complete. An attacker able to block that handshake
 *      downgrades the connection, and the application never notices.
 *   2. TLS without certificate verification is no better than plaintext against
 *      a man in the middle: the attacker presents their own certificate, the
 *      client accepts it, and the traffic is decrypted in the middle.
 *
 * The policy is therefore inverted from the default: TLS is required, and the
 * server certificate is verified against a pinned CA unless a deployment opts
 * out explicitly for local development.
 */
export type DatabaseSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full'

export interface DatabaseTlsInput {
  mode: DatabaseSslMode
  /** PEM ca file. Required by the verify-* modes; optional for `require`. */
  caFile?: string
  /** PEM client certificate, for mutual TLS. Optional. */
  certFile?: string
  /** PEM client private key, for mutual TLS. Optional. */
  keyFile?: string
}

/**
 * Maps the lab's `ssl-mode` ladder onto the object node-postgres forwards to
 * `tls.connect`.
 *
 * The mapping, side by side with the lab:
 *
 *   sslmode        libpq meaning             node-postgres equivalent
 *   ------------   -----------------------   ---------------------------------
 *   disable        never use TLS             `ssl: false`
 *   require        encrypt, do not verify    `rejectUnauthorized: false`
 *   verify-ca      verify the chain          `rejectUnauthorized: true`
 *   verify-full    chain + hostname          `rejectUnauthorized: true`
 *
 * Note the one honest imprecision: node's TLS layer always checks the hostname
 * when `rejectUnauthorized` is true, so `verify-ca` and `verify-full` behave
 * identically here. They are kept distinct because the deployment sets
 * `verify-full`, and collapsing them would hide which guarantee is in force.
 *
 * This function is pure: it takes the already-read PEM text, so the decision
 * can be unit-tested without touching the filesystem.
 */
export function databaseSslOptions(input: {
  mode: DatabaseSslMode
  ca?: string
  cert?: string
  key?: string
}): ConnectionOptions | false {
  if (input.mode === 'disable') return false

  return {
    // `require` asks node to encrypt but not to verify: the lab's REQUIRED.
    // Anything stronger turns verification on, which is what closes the MITM
    // gap that REQUIRED leaves open.
    rejectUnauthorized: input.mode !== 'require',
    minVersion: 'TLSv1.2',
    ...(input.ca ? { ca: input.ca } : {}),
    ...(input.cert ? { cert: input.cert } : {}),
    ...(input.key ? { key: input.key } : {}),
  }
}

/**
 * Reads the configured PEM files, then maps them. Split from the pure function
 * above so the filesystem access has exactly one home.
 */
export function loadDatabaseSsl(input: DatabaseTlsInput): ConnectionOptions | false {
  if (input.mode === 'disable') return false
  if (input.mode !== 'require' && !input.caFile) {
    throw new Error(
      `DATABASE_SSL_MODE=${input.mode} requires DATABASE_SSL_CA_FILE: ` +
        'refusing to connect with TLS but without verifying the server certificate.',
    )
  }

  const read = (path?: string) => (path ? readFileSync(path, 'utf8') : undefined)

  return databaseSslOptions({
    mode: input.mode,
    ca: read(input.caFile),
    cert: read(input.certFile),
    key: read(input.keyFile),
  })
}

/**
 * One-line description of the guarantee a mode provides, for `/ready` and for
 * the operator log at boot. A deployment should never have to infer whether its
 * traffic is encrypted from the absence of an error message.
 */
export function describeSslMode(mode: DatabaseSslMode): string {
  switch (mode) {
    case 'disable':
      return 'plaintext (no TLS)'
    case 'require':
      return 'encrypted, certificate NOT verified'
    case 'verify-ca':
      return 'encrypted, certificate verified'
    case 'verify-full':
      return 'encrypted, certificate and hostname verified'
  }
}

export interface DatabaseTlsSummary {
  mode: DatabaseSslMode
  guarantee: string
  /** The CA this process will trust, when one is configured. */
  caFile?: string
  /**
   * SHA-256 of that CA, in the same `AA:BB:…` form as
   * `openssl x509 -noout -fingerprint -sha256`.
   *
   * This is the number that makes `SELF_SIGNED_CERT_IN_CHAIN` diagnosable in
   * one step: the error means the CA here is not the CA that signed the
   * certificate the server presents, and comparing the two fingerprints proves
   * it instead of leaving it as a guess. PostgreSQL only reads its certificate
   * at start, so a deploy that regenerated the CA while the server kept running
   * is the usual cause.
   */
  caFingerprint?: string
}

/**
 * Describes the TLS policy actually in force, without opening a connection.
 * Logged at boot so the operator can see which CA the process pinned; the same
 * summary is what `/ready` reports for the live session.
 */
export function describeDatabaseTls(input: {
  mode: DatabaseSslMode
  caFile?: string
}): DatabaseTlsSummary {
  const summary: DatabaseTlsSummary = {
    mode: input.mode,
    guarantee: describeSslMode(input.mode),
  }

  if (!input.caFile) return summary
  summary.caFile = input.caFile

  try {
    summary.caFingerprint = new X509Certificate(readFileSync(input.caFile)).fingerprint256
  } catch {
    // A missing or malformed CA is reported by `loadDatabaseSsl`, which is the
    // function that has to refuse the connection. This one only describes, so
    // it must never be the thing that throws.
  }

  return summary
}