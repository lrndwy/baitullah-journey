#!/usr/bin/env node
/**
 * End-to-end harness for the audit-trail lab (MODUL VIII — Konfigurasi Audit
 * Trail dan Logging Database).
 *
 *   node scripts/db-audit-lab.mjs
 *
 * It reproduces the module's scenario against PostgreSQL and then *checks* the
 * result instead of only printing it:
 *
 *   1. logging is actually on (the module's "cek status logging");
 *   2. a normal read, a normal write, a failed login and a refused DDL are run;
 *   3. a destructive statement is run and must be caught;
 *   4. the server log is read back and analysed.
 *
 * A pass means the database recorded who did what, when, and from where — the
 * property the module's success indicators ask for. Exit code 0 = every
 * expectation held; non-zero = the first one that did not.
 *
 * The analysis itself lives in `@app/core` (`analyzePostgresLog`) so the same
 * rules that classify statements here are the ones under unit test.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { analyzePostgresLog, statementOf } from '../packages/core/dist/audit/log-analysis.js'

// `pg` belongs to the workspace packages, not the repository root.
const require = createRequire(new URL('../packages/core/package.json', import.meta.url))
const { Client } = require('pg')

const ROOT = new URL('../', import.meta.url)
const CA_FILE = fileURLToPath(new URL('docker/postgres/certs/ca-cert.pem', ROOT))
const LAB_SQL = readFileSync(new URL('docker/postgres/audit-lab.sql', ROOT), 'utf8')
const MARKER = 'AUDIT-LAB-MARKER'

const results = []
let failures = 0

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
  console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/app')
const appDb = decodeURIComponent(url.pathname.replace(/^\//, '') || 'app')

const ssl = {
  ca: readFileSync(CA_FILE, 'utf8'),
  rejectUnauthorized: true,
}

function client(user, password, database = appDb) {
  return new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    user,
    password,
    database,
    ssl,
  })
}

/** Runs a query, resolving to `{ ok, error }` so an expected failure is data. */
async function tryQuery(connection, sql, params) {
  try {
    const result = await connection.query(sql, params)
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error }
  }
}

async function main() {
  console.log('=== MODUL VIII — Audit Trail & Logging Database ===')
  console.log(`server : ${url.hostname}:${url.port || 5432}  db: ${appDb}\n`)

  const admin = client('postgres', decodeURIComponent(url.password || 'postgres'))
  await admin.connect()

  // ── 1. Cek status logging (langkah 5.2) ───────────────────────────────────
  console.log('[1] Status logging (pg_settings)')
  const settings = Object.fromEntries(
    (
      await admin.query(
        `SELECT name, setting FROM pg_settings WHERE name IN
         ('log_statement','log_connections','log_disconnections','logging_collector','log_directory','log_filename')`,
      )
    ).rows.map((r) => [r.name, r.setting]),
  )
  for (const [name, value] of Object.entries(settings)) console.log(`      ${name.padEnd(20)} = ${value}`)
  record('log_statement = all (padanan general log)', settings.log_statement === 'all', settings.log_statement)
  record('log_connections = on (login tercatat)', settings.log_connections === 'on', settings.log_connections)
  record('log_disconnections = on', settings.log_disconnections === 'on', settings.log_disconnections)
  record('logging_collector = on (ada berkas log)', settings.logging_collector === 'on', settings.logging_collector)

  const logFile = (await admin.query('SELECT pg_current_logfile() AS f')).rows[0].f
  console.log(`\n      berkas log = ${logFile}`)
  record('berkas log terdeteksi', typeof logFile === 'string' && logFile.length > 0, logFile)

  // ── 2. Menyiapkan tabel dan akun lab (langkah 5.5) ────────────────────────
  console.log('\n[2] Menyiapkan tabel & akun lab (audit-lab.sql)')
  await admin.query(LAB_SQL)
  console.log('      skema audit_lab, tabel transaksi & sementara, akun user1 siap')

  // ── 3. Simulasi aktivitas user (langkah 5.5 dan bab 6) ────────────────────
  console.log('\n[3] Simulasi aktivitas')
  await admin.query(`SELECT '${MARKER}-' || now()::text`)

  const user1 = client('user1', 'User1#2026Safe')
  await user1.connect()
  console.log('      user1 tersambung via TCP')

  const read = await tryQuery(user1, 'SELECT * FROM audit_lab.transaksi;')
  record('user1 menjalankan SELECT', read.ok, `${read.result?.rowCount ?? 0} baris`)

  const write = await tryQuery(
    user1,
    `INSERT INTO audit_lab.transaksi (nama, jumlah, tanggal) VALUES ($1,$2,$3)`,
    ['Andi', 100000, '2026-01-01'],
  )
  record('user1 menjalankan INSERT', write.ok)

  // Query mencurigakan, dijalankan akun yang tidak berhak: harus DITOLAK.
  const refused = await tryQuery(user1, 'DROP TABLE audit_lab.transaksi;')
  record(
    'user1 menjalankan DROP TABLE → DITOLAK',
    !refused.ok && refused.error.code === '42501',
    refused.ok ? 'DILOLOSKAN (salah)' : `${refused.error.code} ${refused.error.message}`,
  )
  await user1.end()

  // Login gagal (bab 6.3): kata sandi salah, koneksi harus ditolak.
  const badLogin = client('user1', 'SalahSekali#2026')
  const failed = await (async () => {
    try {
      await badLogin.connect()
      await badLogin.end()
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  })()
  record(
    'Login gagal (kata sandi salah) → DITOLAK',
    !failed.ok && failed.error.code === '28P01',
    failed.ok ? 'DIBERI AKSES (salah)' : `${failed.error.code} ${failed.error.message}`,
  )

  // Query destruktif yang BERHASIL, dijalankan superuser, untuk membuktikan
  // bahwa aksi mencurigakan tetap terekam ketika pelakunya sah.
  await admin.query('DELETE FROM audit_lab.sementara;')
  await admin.query('DROP TABLE audit_lab.sementara;')
  console.log('      superuser menjalankan DELETE tanpa WHERE lalu DROP TABLE')

  // ── 4. Membaca log (langkah 5.6) ──────────────────────────────────────────
  console.log('\n[4] Membaca log server (pg_read_file)')
  const full = (await admin.query('SELECT pg_read_file(pg_current_logfile()) AS t')).rows[0].t
  const markerAt = full.lastIndexOf(MARKER)
  const segment = markerAt >= 0 ? full.slice(full.lastIndexOf('\n', markerAt) + 1) : full
  const lines = segment.split('\n').filter((l) => l.trim() !== '').length
  console.log(`      ${lines} baris log sejak penanda dicatat`)
  record('log memuat aktivitas lab', markerAt >= 0 && lines > 0, `${lines} baris`)

  // ── 5. Analisis (langkah 5.7) ─────────────────────────────────────────────
  console.log('\n[5] Analisis log')
  const summary = analyzePostgresLog(segment)

  console.log(`      user terlihat    : ${summary.users.join(', ') || '-'}`)
  console.log(`      klien terlihat   : ${summary.clients.join(', ') || '-'}`)
  console.log(`      pernyataan       : ${summary.statements.length}`)
  console.log(`      login gagal      : ${summary.authenticationFailures.length}`)
  console.log(`      akses ditolak    : ${summary.deniedAccess.length}`)
  console.log(`      mencurigakan     : ${summary.suspicious.length}`)

  const sqlOf = (entries) => entries.map((s) => statementOf(s.line) ?? s.line.message)
  const statements = sqlOf(summary.statements)

  record('SELECT user1 terekam', statements.some((s) => /SELECT \* FROM audit_lab\.transaksi/i.test(s)))
  record('INSERT user1 terekam', statements.some((s) => /INSERT INTO audit_lab\.transaksi/i.test(s)))
  record('login gagal terekam', summary.authenticationFailures.length >= 1)
  record('akses yang ditolak terekam', summary.deniedAccess.length >= 1)
  record(
    'DROP TABLE dikenali mencurigakan',
    summary.suspicious.some((s) => /DROP TABLE/i.test(statementOf(s.line) ?? '')),
  )

  const suspicious = summary.suspicious.map((s) => ({
    sql: (statementOf(s.line) ?? '').replace(/\s+/g, ' ').trim(),
    reasons: s.assessment.reasons.join('; '),
  }))

  console.log('\n[6] Aktivitas mencurigakan')
  if (suspicious.length === 0) {
    console.log('      (tidak ada)')
  } else {
    for (const s of suspicious) console.log(`      • ${s.sql}\n        → ${s.reasons}`)
  }
  record('minimal satu aktivitas mencurigakan teridentifikasi', suspicious.length >= 1)

  await admin.end()

  console.log('\n=== Ringkasan ===')
  console.log(`  ${results.length - failures}/${results.length} ekspektasi terpenuhi`)
  if (failures > 0) {
    console.log(`  ${failures} ekspektasi TIDAK terpenuhi`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  if (/password authentication failed/.test(error.message)) {
    console.error('\nGagal menyambung sebagai postgres:', error.message)
    console.error('Set DATABASE_URL bila berbeda dari postgres://postgres:postgres@localhost:5432/app')
  } else {
    console.error('\nHarness gagal:', error)
  }
  process.exitCode = 1
})
