#!/usr/bin/env node
/**
 * Proves the API's own database pool connects over TLS, and that the settings
 * which are supposed to *fail* actually fail (MODUL VII — Enkripsi Koneksi
 * Database / SSL-TLS).
 *
 *   DATABASE_URL='postgres://postgres:pw@127.0.0.1:55433/postgres' \
 *   DATABASE_SSL_MODE=verify-full \
 *   DATABASE_SSL_CA_FILE=docker/postgres/certs/ca-cert.pem \
 *   node scripts/smoke-db-tls.mjs
 *
 * It imports `@app/core` — the same module the API builds its pool from — so a
 * pass here means the application path is encrypted, not just that `psql` can
 * reach the server. That distinction is the whole point: a server with
 * `ssl = on` and a client that silently falls back to plaintext is the failure
 * mode this practicum exists to make visible.
 *
 * Exit code 0 = every expectation held. Non-zero = the first one that did not.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { databaseSslOptions, describeSslMode } from '../packages/core/dist/db/tls.js'

// `pg` is a dependency of the workspace packages, not of the repository root,
// so it is resolved from `@app/core` — the package whose pool this script is
// validating. Root-level `node` would not find it otherwise.
const require = createRequire(new URL('../packages/core/package.json', import.meta.url))
const { Pool } = require('pg')

const results = []
let failures = 0

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
}

/**
 * Opens one connection with an explicit TLS policy and reports what the server
 * says about it. Uses `pg` directly rather than @app/core because each case
 * needs a *different* policy than the configured one — that is the comparison
 * being demonstrated.
 */
async function probe({ label, mode, caFile, connectionString }) {
  const ca = caFile ? readFileSync(caFile, 'utf8') : undefined
  const pool = new Pool({
    connectionString: connectionString ?? process.env.DATABASE_URL,
    ssl: databaseSslOptions({ mode, ca }),
    connectionTimeoutMillis: 5000,
  })

  try {
    const { rows } = await pool.query(
      `select s.ssl, s.version, s.cipher, s.bits
         from pg_stat_ssl s
         join pg_stat_activity a using (pid)
        where a.pid = pg_backend_pid()`,
    )
    const row = rows[0]
    return { connected: true, ssl: row?.ssl ?? false, protocol: row?.version, cipher: row?.cipher, bits: row?.bits }
  } catch (error) {
    return { connected: false, error: String(error.message ?? error) }
  } finally {
    await pool.end().catch(() => {})
  }
}

const CA = process.env.DATABASE_SSL_CA_FILE

async function main() {
  console.log('== Database connection encryption smoke test ==')
  console.log(`   mode (configured): ${process.env.DATABASE_SSL_MODE ?? 'verify-full'}`)
  console.log(`   ca file          : ${CA ?? '(none)'}`)
  console.log()

  // 1. The production path: encrypt AND verify. ---------------------------
  const verified = await probe({ label: 'verify-full', mode: 'verify-full', caFile: CA })
  record(
    'verify-full: connects and the session is encrypted',
    verified.connected && verified.ssl === true,
    verified.connected
      ? `${verified.protocol} / ${verified.cipher} / ${verified.bits} bit`
      : verified.error,
  )

  // 2. Encrypted but unverified: works, and is the weaker guarantee. ------
  const unverified = await probe({ label: 'require', mode: 'require', caFile: CA })
  record(
    'require: connects, still encrypted, certificate not checked',
    unverified.connected && unverified.ssl === true,
    unverified.connected ? `${unverified.protocol} / ${unverified.cipher}` : unverified.error,
  )

  // 3. Verification must actually reject a server it cannot vouch for. -----
  //    A wrong CA is the test: if this connects, `rejectUnauthorized` is not
  //    reaching node and the "verify" modes are decoration.
  const wrongCa = await probe({
    label: 'verify-full/wrong-ca',
    mode: 'verify-full',
    caFile: '/etc/ssl/cert.pem',
  })
  record(
    'verify-full with an unrelated CA: REFUSED',
    wrongCa.connected === false,
    wrongCa.connected ? 'connected — certificate verification is not in force!' : wrongCa.error,
  )

  // 4. Plaintext must be refused for a role pinned to TLS. -----------------
  //    The check targets `secure_user`, which the lab's pg_hba.conf pins with
  //    `hostnossl ... reject`. The application's own role is deliberately left
  //    on the general rule, so testing it here would prove nothing about the
  //    pinning — it would only show that unauthenticated plaintext is possible,
  //    which is a different question.
  const pinnedUrl = new URL(process.env.DATABASE_SSL_PINNED_URL ?? process.env.DATABASE_URL)
  const pinned = await probe({ label: 'disable', mode: 'disable', connectionString: pinnedUrl.href })
  record(
    `disable as "${pinnedUrl.username}": server REFUSES plaintext (pg_hba hostnossl reject)`,
    pinned.connected === false,
    pinned.connected
      ? 'connected in plaintext — the role is not actually pinned to TLS!'
      : pinned.error,
  )

  // 5. The mode descriptions must state the real guarantee. ---------------
  record(
    'describeSslMode distinguishes "encrypted" from "verified"',
    describeSslMode('require').includes('NOT verified') &&
      describeSslMode('verify-full').includes('hostname verified'),
    `${describeSslMode('require')} | ${describeSslMode('verify-full')}`,
  )

  console.log('== Results ==')
  for (const { name, ok, detail } of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
    if (detail) console.log(`      ${detail}`)
  }
  console.log()
  console.log(failures === 0 ? `all ${results.length} expectations held` : `${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()
