#!/usr/bin/env node
/**
 * End-to-end harness for the backup & recovery lab (MODUL IX — Backup &
 * Recovery Secure Configuration).
 *
 *   node scripts/db-backup-lab.mjs
 *
 * It runs the module's scenario against the project's own PostgreSQL 17 cluster
 * and then *checks* the result instead of only printing it:
 *
 *   1. database dan tabel modul dibuat (langkah 5.1);
 *   2. full backup dibuat dan dapat dibaca kembali (langkah 5.2);
 *   3. backup diferensial dibuat untuk data yang berubah setelah full backup;
 *   4. kerusakan disimulasikan: baris dihapus, nilai diacak-acak seperti
 *      ransomware, lalu database-nya di-DROP (langkah 5.3);
 *   5. recovery dijalankan dari kedua bentuk backup (langkah 5.4);
 *   6. sidik jari data sebelum dan sesudah recovery dibandingkan (pengujian);
 *   7. backup diamankan: direktori 700, berkas 600, kompresi, enkripsi
 *      AES-256-GCM, checksum SHA-256, retensi, dan salinan offsite (langkah 5.5).
 *
 * A pass means all five of the module's success indicators hold. Exit code 0 =
 * every expectation held; non-zero = at least one did not.
 *
 * Why the client tools run inside the container: the host's `pg_dump` may be a
 * different major version from the server, and a dump taken by 18.x restores
 * into 17 only by accident. `PG_CONTAINER` pins both ends to the same binary.
 */
import { spawnSync } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const LAB_SQL = readFileSync(join(ROOT, 'docker/postgres/backup-lab.sql'), 'utf8')

const CONTAINER = process.env.PG_CONTAINER ?? 'baitullah-journey-postgres-1'
const LAB_DB = 'backup_db'
const SQL_DB = 'backup_db_sql'
const SECURE_DB = 'backup_db_secure'

const WORK = join(ROOT, '.backups/lab')
const SECURE = join(WORK, 'secure')
const OFFSITE = join(WORK, 'offsite')
const PASSPHRASE = process.env.BACKUP_PASSPHRASE ?? 'praktikum-modul-ix-passphrase'

const results = []
let failures = 0

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
  console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const human = (bytes) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MiB`
    : `${(bytes / 1024).toFixed(1)} KiB`

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

// ── client tools, pinned to the server's own version ────────────────────────
function inContainer(args, input) {
  const result = spawnSync(
    'docker',
    ['exec', '-i', '-e', 'PGPASSWORD=postgres', CONTAINER, ...args],
    { input, maxBuffer: 512 * 1024 * 1024 },
  )
  if (result.status !== 0) {
    throw new Error(
      `${args[0]} gagal (exit ${result.status}): ${result.stderr?.toString().trim() || 'tanpa pesan'}`,
    )
  }
  return result.stdout
}

const pgDump = (extra) => inContainer(['pg_dump', '-U', 'postgres', ...extra])
const psqlFile = (database, file) =>
  inContainer(['psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-f', '-'], file)

// ── SQL, through the same container as the client tools ─────────────────────
// Deliberately no `pg` here: the lab must run on a machine that has Docker and
// nothing else, which is also the only dependency the client tools already have.
function query(database, sql) {
  return inContainer(['psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql])
    .toString()
    .trim()
}

const databaseExists = (name) =>
  query('postgres', `SELECT 1 FROM pg_database WHERE datname = '${name}'`) === '1'

/** The backup/recovery check that matters: the rows themselves, hashed. */
function fingerprint(database) {
  const hash = createHash('sha256')
  const counts = {}
  for (const table of ['backup_lab.data_karyawan', 'backup_lab.pendaftaran']) {
    const rows = query(
      database,
      `SELECT coalesce(json_agg(x), '[]') FROM (SELECT * FROM ${table} ORDER BY id) x`,
    )
    counts[table.split('.')[1]] = JSON.parse(rows).length
    hash.update(`${table}|${rows}\n`)
  }
  return { counts, digest: hash.digest('hex') }
}

// ── AES-256-GCM, the shape a backup archive should be sealed in ─────────────
const MAGIC = Buffer.from('BJBK1') // Baitullah Journey BacKup, format 1

function seal(plain, passphrase) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  // magic | salt(16) | iv(12) | tag(16) | ciphertext — everything needed to open
  // it except the passphrase, which is never written next to the archive.
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ciphertext])
}

function open(sealed, passphrase) {
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('bukan arsip BJBK1')
  let at = MAGIC.length
  const salt = sealed.subarray(at, (at += 16))
  const iv = sealed.subarray(at, (at += 12))
  const tag = sealed.subarray(at, (at += 16))
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(sealed.subarray(at)), decipher.final()])
}

function mode(path) {
  return (statSync(path).mode & 0o777).toString(8)
}

/** Newest-first, so retention can drop everything past the keep count. */
const rotations = (dir) =>
  readdirSync(dir)
    .filter((name) => name.startsWith('backup_db-') && name.endsWith('.gcm') && !name.includes('offsite'))
    .sort()
    .reverse()

async function main() {
  // A permissions bug anywhere in the lab is a lab result, not a surprise, so
  // the process itself is tightened before it writes any archive.
  process.umask(0o077)
  await rm(WORK, { recursive: true, force: true })
  await mkdir(SECURE, { recursive: true, mode: 0o700 })
  await mkdir(OFFSITE, { recursive: true, mode: 0o700 })
  chmodSync(SECURE, 0o700)
  chmodSync(OFFSITE, 0o700)

  // ── [1] langkah 5.1 — database dan tabel ─────────────────────────────────
  console.log('\n[1] Membuat database dan tabel (langkah 5.1)')
  for (const name of [LAB_DB, SQL_DB, SECURE_DB]) {
    query('postgres', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }
  query('postgres', `CREATE DATABASE ${LAB_DB}`)
  psqlFile(LAB_DB, LAB_SQL)

  const before = await fingerprint(LAB_DB)
  console.log(`      ${LAB_DB}: data_karyawan=${before.counts.data_karyawan} baris, ` +
    `pendaftaran=${before.counts.pendaftaran} baris`)
  console.log(`      sidik jari: ${before.digest}`)
  record(
    'database dan tabel modul dibuat',
    before.counts.data_karyawan === 120 && before.counts.pendaftaran === 240,
    'data_karyawan 120 baris + pendaftaran 240 baris',
  )

  // ── [2] langkah 5.2 — full backup ────────────────────────────────────────
  console.log('\n[2] Full backup (langkah 5.2)')
  const dumpPath = join(WORK, `${LAB_DB}.dump`)
  const sqlPath = join(WORK, `${LAB_DB}.sql`)

  const dump = pgDump(['-d', LAB_DB, '--format=custom', '--compress=9', '--no-owner', '--no-privileges'])
  writeFileSync(dumpPath, dump)
  const plain = pgDump(['-d', LAB_DB, '--format=plain', '--clean', '--if-exists', '--no-owner', '--no-privileges'])
  writeFileSync(sqlPath, plain)

  const dumpDigest = sha256(dump)
  console.log(`      ${relative(ROOT, dumpPath)}  ${human(dump.byteLength)}  sha256 ${dumpDigest.slice(0, 16)}…`)
  console.log(`      ${relative(ROOT, sqlPath)}   ${human(plain.byteLength)}`)
  record('full backup custom-format dibuat', dump.byteLength > 0, `${human(dump.byteLength)}`)
  const copyBlocks = (plain.toString().match(/^COPY backup_lab\./gm) ?? []).length
  record('full backup plain-SQL dibuat',
    plain.includes('CREATE TABLE backup_lab.data_karyawan') && copyBlocks >= 2,
    `${human(plain.byteLength)}, ${copyBlocks} blok COPY`)

  // An archive that cannot be listed is not a backup yet.
  const toc = inContainer(['pg_restore', '-l'], dump).toString()
  const tocTables = toc.split('\n').filter((line) => /TABLE DATA/.test(line)).length
  record('arsip dapat dibaca kembali (pg_restore -l)', tocTables >= 2, `${tocTables} entri TABLE DATA`)

  // ── [3] backup diferensial ───────────────────────────────────────────────
  console.log('\n[3] Backup diferensial (teori 2.1)')
  query(
    LAB_DB,
    `INSERT INTO backup_lab.pendaftaran (karyawan_id, paket, tanggal)
     SELECT 1 + (n % 120), 'Umrah Reguler 9 Hari', date '2026-10-01' + n
     FROM generate_series(1, 5) AS n`,
  )
  const countsAfterInsert = await fingerprint(LAB_DB)
  const delta = pgDump([
    '-d', LAB_DB, '--format=custom', '--compress=9', '--no-owner', '--no-privileges',
    '--table=backup_lab.pendaftaran', '--data-only',
  ])
  const deltaPath = join(WORK, `${LAB_DB}-pendaftaran-delta.dump`)
  writeFileSync(deltaPath, delta)
  const deltaToc = inContainer(['pg_restore', '-l'], delta).toString()

  console.log(`      5 baris pendaftaran ditambahkan setelah full backup ` +
    `(pendaftaran ${before.counts.pendaftaran} → ${countsAfterInsert.counts.pendaftaran})`)
  console.log(`      delta: ${relative(ROOT, deltaPath)}  ${human(delta.byteLength)} ` +
    `(full backup ${human(dump.byteLength)})`)
  record(
    'backup diferensial hanya memuat data yang berubah',
    deltaToc.includes('TABLE DATA backup_lab pendaftaran') &&
      !deltaToc.includes('TABLE DATA backup_lab data_karyawan') &&
      delta.byteLength < dump.byteLength,
    `${human(delta.byteLength)} vs ${human(dump.byteLength)}`,
  )

  // ── [4] langkah 5.3 — simulasi kerusakan ─────────────────────────────────
  console.log('\n[4] Simulasi kerusakan (langkah 5.3)')
  query(LAB_DB, 'DELETE FROM backup_lab.pendaftaran WHERE id > 240')
  const tampered = Number(
    query(
      LAB_DB,
      `WITH changed AS (
         UPDATE backup_lab.data_karyawan SET nama = 'ENCRYPTED_BY_RANSOMWARE' RETURNING 1
       ) SELECT count(*) FROM changed`,
    ),
  )
  console.log(`      ${tampered} baris data_karyawan diubah (ransomware), 5 baris pendaftaran dihapus`)
  query('postgres', `DROP DATABASE ${LAB_DB} WITH (FORCE)`)
  const gone = !(await databaseExists(LAB_DB))
  console.log(`      DROP DATABASE ${LAB_DB} → ${gone ? 'database tidak ada' : 'masih ada'}`)
  record('kerusakan terdeteksi: database hilang', gone, `${LAB_DB} tidak ada di pg_database`)

  // ── [5] langkah 5.4 — recovery ───────────────────────────────────────────
  console.log('\n[5] Recovery (langkah 5.4)')
  query('postgres', `CREATE DATABASE ${LAB_DB}`)
  query('postgres', `CREATE DATABASE ${SQL_DB}`)
  inContainer(['pg_restore', '-U', 'postgres', '-d', LAB_DB, '--no-owner', '--no-privileges'], dump)
  psqlFile(SQL_DB, plain)

  const restored = await fingerprint(LAB_DB)
  const restoredSql = await fingerprint(SQL_DB)
  console.log(`      pg_restore  → ${LAB_DB}: sidik jari ${restored.digest}`)
  console.log(`      psql -f     → ${SQL_DB}: sidik jari ${restoredSql.digest}`)
  record('recovery dengan pg_restore berhasil', restored.digest === before.digest, 'custom-format')
  record('recovery dengan psql -f berhasil', restoredSql.digest === before.digest, 'plain-SQL')

  // ── [6] pengujian — data sebelum vs sesudah ──────────────────────────────
  console.log('\n[6] Pengujian: data sebelum vs sesudah backup')
  const orphans = Number(
    query(
      LAB_DB,
      `SELECT count(*) FROM backup_lab.pendaftaran p
       LEFT JOIN backup_lab.data_karyawan k ON k.id = p.karyawan_id WHERE k.id IS NULL`,
    ),
  )
  const nextId = Number(
    query(
      LAB_DB,
      `INSERT INTO backup_lab.data_karyawan (nama, jabatan)
       VALUES ('Uji Sequence', 'Staf Administrasi') RETURNING id`,
    ),
  )
  query(LAB_DB, `DELETE FROM backup_lab.data_karyawan WHERE id = ${nextId}`)
  const sample = JSON.parse(
    query(
      LAB_DB,
      `SELECT json_build_object('id', id, 'nama', nama, 'jabatan', jabatan)
       FROM backup_lab.data_karyawan WHERE id = 1`,
    ),
  )

  console.log(`      jumlah baris: ${JSON.stringify(restored.counts)} (sebelum: ${JSON.stringify(before.counts)})`)
  console.log(`      contoh baris id=1: ${JSON.stringify(sample)}`)
  record('jumlah baris sama sebelum dan sesudah recovery',
    JSON.stringify(restored.counts) === JSON.stringify(before.counts))
  record('isi baris sama sebelum dan sesudah recovery', restored.digest === before.digest,
    restored.digest.slice(0, 16) + '…')
  record('relasi induk→anak utuh (tidak ada baris yatim)', orphans === 0)
  record('sequence ikut pulih (INSERT baru melanjutkan id)', nextId === 121, `id berikutnya ${nextId}`)

  // ── [7] langkah 5.5 — backup secure ──────────────────────────────────────
  console.log('\n[7] Backup secure (langkah 5.5)')

  // 7a. berkas terkunci: direktori 700, berkas 600, umask 077.
  const gz = gzipSync(dump, { level: 9 })
  const rotation = join(SECURE, `${LAB_DB}-2026-12-13-01.dump.gz`)
  writeFileSync(rotation, gz, { mode: 0o600 })

  const passFile = join(SECURE, '.passphrase')
  writeFileSync(passFile, `${PASSPHRASE}\n`, { mode: 0o600 })
  chmodSync(passFile, 0o600)

  const openSslGz = join(WORK, `${LAB_DB}.dump.gz`)
  writeFileSync(openSslGz, gz)
  const openSslEnc = spawnSync('openssl', [
    'enc', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-salt',
    '-in', openSslGz, '-out', `${openSslGz}.enc`, '-pass', `file:${passFile}`,
  ])
  if (openSslEnc.status !== 0) throw new Error(`openssl enc gagal: ${openSslEnc.stderr?.toString()}`)
  const openSslSealed = readFileSync(`${openSslGz}.enc`)
  console.log(`      kompresi gzip: ${human(dump.byteLength)} → ${human(gz.byteLength)} ` +
    `(${(100 - (gz.byteLength / dump.byteLength) * 100).toFixed(1)}% lebih kecil)`)
  console.log(`      openssl enc aes-256-cbc: ${relative(ROOT, `${openSslGz}.enc`)} ${human(openSslSealed.byteLength)}`)
  record('berkas backup terkompresi', gz.byteLength < dump.byteLength, human(gz.byteLength))

  // 7b. enkripsi terautentikasi (AES-256-GCM) — bentuk yang dipakai aplikasi.
  const sealed = seal(gz, PASSPHRASE)
  const sealedPath = join(SECURE, `${LAB_DB}-2026-12-13-01.dump.gz.gcm`)
  writeFileSync(sealedPath, sealed, { mode: 0o600 })

  const sealedDigest = sha256(sealed)
  const sums = join(SECURE, 'SHA256SUMS')
  writeFileSync(sums, `${sealedDigest}  ${relative(SECURE, sealedPath)}\n`, { mode: 0o600 })

  // A tampered ciphertext must be *unreadable*, not merely different: that is
  // what separates GCM from the module's CBC command.
  const tamperedDir = join(WORK, 'tamper')
  await mkdir(tamperedDir, { recursive: true, mode: 0o700 })
  const tamperedPath = join(tamperedDir, 'tampered.gcm')
  const tamperedSealed = Buffer.from(sealed)
  tamperedSealed[tamperedSealed.length - 40] ^= 0xff
  writeFileSync(tamperedPath, tamperedSealed, { mode: 0o600 })
  let tamperRejected = false
  try {
    open(tamperedSealed, PASSPHRASE)
  } catch {
    tamperRejected = true
  }
  let wrongKeyRejected = false
  try {
    open(sealed, 'passphrase-yang-salah')
  } catch {
    wrongKeyRejected = true
  }
  // The module's CBC file, by contrast, still "decrypts" its way to garbage.
  const cbcTampered = Buffer.from(openSslSealed)
  cbcTampered[cbcTampered.length - 40] ^= 0xff
  writeFileSync(join(tamperedDir, 'tampered.enc'), cbcTampered, { mode: 0o600 })
  const cbcResult = spawnSync('openssl', [
    'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000',
    '-in', join(tamperedDir, 'tampered.enc'), '-out', join(tamperedDir, 'tampered.out'),
    '-pass', `file:${passFile}`,
  ])
  const cbcSilent = cbcResult.status === 0

  console.log(`      ${relative(ROOT, sealedPath)}  ${human(sealed.byteLength)} (AES-256-GCM)`)
  console.log(`      SHA256SUMS  ${sealedDigest.slice(0, 16)}…`)
  console.log(`      uji ubahan: GCM → ${tamperRejected ? 'ditolak' : 'DITERIMA'}, ` +
    `CBC openssl → ${cbcSilent ? 'lolos tanpa peringatan' : 'ditolak'}`)
  record('backup terenkripsi AES-256-GCM', sealed.byteLength > 0)
  record('kunci salah ditolak', wrongKeyRejected)
  record('berkas yang diubah ditolak (integritas terautentikasi)', tamperRejected)
  record('integritas berkas dapat diperiksa (SHA-256)', sha256(readFileSync(sealedPath)) === sealedDigest)
  record('openssl CBC tidak mendeteksi ubahan (temuan analisis)', cbcSilent,
    'integritas CBC hanya dari checksum, bukan dari cipher')

  // 7c. hak akses: mode direktori/berkas, dan percobaan baca dari uid lain.
  const secureMode = mode(SECURE)
  const fileMode = mode(sealedPath)
  const passMode = mode(passFile)
  // A macOS bind mount is shared through a VM, so mode bits there do not prove
  // anything. The demo therefore runs on an ext4 volume inside Docker, where a
  // different uid is genuinely a different user: uid 0 (the owner) reads the
  // archive, uid 1000 does not.
  const volume = 'bjb-backup-lab-perms'
  spawnSync('docker', ['volume', 'rm', '-f', volume])
  spawnSync('docker', ['volume', 'create', volume])
  spawnSync(
    'docker',
    ['run', '--rm', '-i', '-v', `${volume}:/b`, 'postgres:17-alpine', 'sh', '-c',
      'umask 077; mkdir -p /b/secure; cat > /b/secure/archive.gcm; chmod 700 /b/secure; ' +
      'chmod 600 /b/secure/archive.gcm; stat -c "%a %n" /b/secure /b/secure/archive.gcm'],
    { input: sealed, maxBuffer: 8 * 1024 * 1024 },
  )
  const ownerRead = spawnSync('docker', ['run', '--rm', '-u', '0:0', '-v', `${volume}:/b`,
    'postgres:17-alpine', 'cat', '/b/secure/archive.gcm'], { maxBuffer: 8 * 1024 * 1024 })
  const outsider = spawnSync('docker', ['run', '--rm', '-u', '1000:1000', '-v', `${volume}:/b`,
    'postgres:17-alpine', 'cat', '/b/secure/archive.gcm'])
  const outsiderVerdict = outsider.status === 0 ? 'TERBACA' : 'DITOLAK'
  spawnSync('docker', ['volume', 'rm', '-f', volume])

  console.log(`      mode: ${relative(ROOT, SECURE)}=${secureMode} ` +
    `berkas=${fileMode} passphrase=${passMode}`)
  console.log(`      baca oleh pemilik (uid 0): ${ownerRead.status === 0 ? 'berhasil' : 'gagal'}, ` +
    `oleh uid 1000: ${outsiderVerdict}`)
  record('direktori backup hanya untuk pemiliknya (700)', secureMode === '700')
  record('berkas backup hanya untuk pemiliknya (600)', fileMode === '600' && passMode === '600')
  record('pengguna lain tidak dapat membaca berkas backup',
    ownerRead.status === 0 && outsider.status !== 0, `uid 1000 → ${outsiderVerdict}`)

  // 7d. retensi: rotasi harian, simpan 3 terbaru.
  const KEEP = 3
  for (const day of ['02', '03', '04']) {
    writeFileSync(join(SECURE, `${LAB_DB}-2026-12-13-${day}.dump.gz.gcm`), sealed, { mode: 0o600 })
  }
  const beforePrune = rotations(SECURE)
  const pruned = []
  for (const name of beforePrune.slice(KEEP)) {
    rmSync(join(SECURE, name))
    pruned.push(name)
  }
  const afterPrune = rotations(SECURE)
  console.log(`      rotasi sebelum retensi: ${beforePrune.length}, sesudah: ${afterPrune.length} ` +
    `(dihapus ${pruned.length})`)
  record('retensi berjalan (menyimpan 3 rotasi terbaru)', afterPrune.length === KEEP, afterPrune.join(', '))

  // 7e. salinan offsite: backup yang hanya ada di disk yang gagal bukan backup.
  // Yang disalin rotasi terbaru yang masih tersimpan, bukan berkas yang baru
  // saja dipangkas retensi.
  const latestSealed = join(SECURE, afterPrune[0])
  const offsitePath = join(OFFSITE, `${LAB_DB}-offsite.dump.gz.gcm`)
  copyFileSync(latestSealed, offsitePath)
  chmodSync(offsitePath, 0o600)
  const offsiteOk = sha256(readFileSync(offsitePath)) === sealedDigest
  console.log(`      salinan offsite: ${relative(ROOT, offsitePath)} (checksum ${offsiteOk ? 'cocok' : 'BEDA'})`)
  record('salinan offsite identik dengan sumbernya', offsiteOk)

  // ── [8] restore dari backup yang terenkripsi ─────────────────────────────
  console.log('\n[8] Recovery dari backup terenkripsi (indikator 4 + 5)')
  const recoveredPlain = gunzipSync(open(readFileSync(latestSealed), PASSPHRASE))
  const recoveredDigest = sha256(recoveredPlain)
  query('postgres', `CREATE DATABASE ${SECURE_DB}`)
  inContainer(['pg_restore', '-U', 'postgres', '-d', SECURE_DB, '--no-owner', '--no-privileges'], recoveredPlain)
  const secureRestored = await fingerprint(SECURE_DB)

  console.log(`      dekripsi + gunzip → sha256 ${recoveredDigest.slice(0, 16)}… ` +
    `(asli ${dumpDigest.slice(0, 16)}…)`)
  console.log(`      pg_restore → ${SECURE_DB}: sidik jari ${secureRestored.digest}`)
  record('berkas terenkripsi dapat dibuka kembali dengan kunci yang benar', recoveredDigest === dumpDigest)
  record('data dari backup terenkripsi identik dengan aslinya', secureRestored.digest === before.digest,
    `${SECURE_DB}`)

  // ── [9] ringkasan indikator keberhasilan modul ───────────────────────────
  const indicator = (needle) => {
    const found = results.filter((entry) => entry.name.includes(needle))
    return found.length > 0 && found.every((entry) => entry.ok)
  }

  const indicators = [
    ['1', 'Melakukan backup database', indicator('full backup')],
    ['2', 'Membuat file backup', statSync(dumpPath).size > 0 && statSync(sqlPath).size > 0],
    ['3', 'Melakukan recovery database', indicator('recovery dengan')],
    ['4', 'Data berhasil dipulihkan', indicator('isi baris sama') && indicator('jumlah baris sama')],
    ['5', 'Menerapkan backup secure', indicator('terenkripsi') && indicator('700') && indicator('600')
      && indicator('retensi') && indicator('offsite')],
  ]

  console.log('\n=== Indikator keberhasilan ===')
  for (const [no, label, ok] of indicators) {
    console.log(`  ${ok ? '✔' : '✘'} ${no}. ${label}`)
  }
  const unmet = indicators.filter(([, , ok]) => !ok)
  const passed = results.filter((entry) => entry.ok).length

  console.log('\n=== Ringkasan ===')
  console.log(`  ${passed}/${results.length} ekspektasi terpenuhi`)
  console.log(`  ${indicators.length - unmet.length}/${indicators.length} indikator keberhasilan tercapai`)
  console.log(`  artefak: ${relative(ROOT, WORK)} (tidak masuk git)`)
  if (failures > 0) {
    console.log(`  ${failures} pemeriksaan TIDAK terpenuhi`)
  }
  if (failures > 0 || unmet.length > 0) process.exitCode = 1
}

main().catch((error) => {
  if (/password authentication failed|ECONNREFUSED/.test(error.message)) {
    console.error('\nGagal menyambung ke PostgreSQL:', error.message)
    console.error(`Jalankan dulu: docker compose -f docker/docker-compose.yml up -d cert-init postgres`)
  } else {
    console.error('\nHarness gagal:', error)
  }
  process.exitCode = 1
})
