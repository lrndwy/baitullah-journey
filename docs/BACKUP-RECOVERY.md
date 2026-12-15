# Backup and recovery, secured

**MODUL IX** asks for the thing every other module assumes: that the data can
come back. Its scenario is a company database after two events — rows deleted,
then the system crashing — and its steps are four commands in MySQL
(`mysqldump`, `DROP DATABASE`, `mysql < backup.sql`) plus an optional half page
on storing the file safely.

This document is that lab applied to this deployment, where the database is
PostgreSQL 17 and the "secure configuration" half is the interesting half. A
backup that exists but is world-readable, unencrypted, unverified and never
restored is not a backup; it is a file that makes people feel safe.

| Concern | Where | What |
| --- | --- | --- |
| Objek praktikum (langkah 5.1) | `docker/postgres/backup-lab.sql` | schema `backup_lab`, `data_karyawan` + `pendaftaran` (FK), 120 + 240 baris |
| Full backup (5.2) | `scripts/db-backup-lab.mjs` | `pg_dump --format=custom` dan `--format=plain` |
| Backup diferensial | same | `pg_dump --table=… --data-only` setelah perubahan |
| Simulasi kerusakan (5.3) | same | hapus baris, `UPDATE` ransomware, `DROP DATABASE … WITH (FORCE)` |
| Recovery (5.4) | same | `pg_restore` dan `psql -f`, ke dua database terpisah |
| Verifikasi (6) | same | sidik jari SHA-256 baris, jumlah baris, FK, sequence |
| Backup secure (5.5) | same | `umask 077`, direktori 700, berkas 600, gzip, AES-256-GCM, `SHA256SUMS`, retensi, salinan offsite |
| Backup tingkat aplikasi | `modules/backup` + `platform/storage` | arsip `.tar.gz` logis di object storage — lihat [STORAGE-AND-BACKUP.md](STORAGE-AND-BACKUP.md) |

The two rows at the bottom and the top are different tools for different
failures. `pg_dump` restores a *database*: one cluster, every object in it,
byte-for-byte including the schema. The application's logical backup restores
*declared tenant data* into an environment that may already have newer work.
Neither replaces the other, and the module only asks for the first.

## MySQL, command by command

| Modul (MySQL) | PostgreSQL | Kenapa berbeda |
| --- | --- | --- |
| `mysqldump -u root -p backup_db > backup_db.sql` | `pg_dump -d backup_db --format=custom` | custom format menyimpan TOC dan bisa dipulihkan selektif; `--format=plain` tetap dipakai untuk jalur "SQL script" yang dikenal modul |
| `mysql -u root -p < backup_db.sql` | `pg_restore -d backup_db` / `psql -f backup_db.sql` | `pg_restore` membaca arsip, `psql -f` membaca skrip |
| `DROP DATABASE backup_db` | `DROP DATABASE … WITH (FORCE)` | `WITH (FORCE)` memutus sesi yang masih menempel — persis keadaan setelah "sistem crash" |
| `zip backup_db.zip …` | `gzip -9` | gzip tidak mengarsipkan banyak berkas, tetapi di sini isinya satu berkas dump |
| `openssl enc -aes-256-cbc -in … -out …` | sama, ditambah `-pbkdf2 -iter 200000` | tanpa `-pbkdf2`, openssl memakai KDF lama (EVP_BytesToKey) yang cepat ditebak; perintah di modul memang berjalan, tetapi dengan kunci yang jauh lebih lemah daripada yang terlihat |
| — | AES-256-GCM (`seal`/`open` di harness) | CBC **tidak punya integritas**: berkas yang diubah tetap "berhasil didekripsi" menjadi sampah. GCM menolak berkas yang diubah |

The last two rows are the module's optional step taken seriously. The harness
runs both and prints the difference:

```
uji ubahan: GCM → ditolak, CBC openssl → lolos tanpa peringatan
```

That single line is the analysis answer to "apa risiko jika backup tidak aman":
an encrypted backup whose integrity is unchecked can be replaced with anything,
and the restore will happily import it.

## Why the client tools run inside the container

`pg_dump` and the server must agree on a version, and the rules are asymmetric: a
newer client may dump an older server, but the archive it produces carries
settings the older server does not know. A dump taken with a local `pg_dump`
18.x into the 17.x service fails at restore time with
`unrecognized configuration parameter "transaction_timeout"` — discovered during
an incident, which is the worst possible moment.

The harness therefore runs `pg_dump`, `pg_restore` and `psql` through
`docker exec` in the database container itself, so both ends are the same
binary. `PG_CONTAINER` overrides the container name; nothing else needs to be
installed on the host.

## What "secure" adds on top of "encrypted"

Five layers, each answering a different attack:

| Layer | Implementasi | Serangan yang dijawab |
| --- | --- | --- |
| Batasi akses berkas | `umask 077`, direktori `700`, berkas `600`, passphrase `600` | dibaca pengguna lain di host yang sama; dibuktikan dengan uid 1000 di volume terpisah yang ditolak |
| Kompresi | gzip level 9 | bukan keamanan, tetapi backup 47% lebih kecil berarti salinan offsite lebih cepat dan lebih murah |
| Enkripsi | AES-256-GCM, kunci dari `scrypt(passphrase, salt)` | disk dicuri, bucket bocor, arsip tersalin ke tempat yang salah |
| Integritas | tag GCM + `SHA256SUMS` | arsip diubah atau rusak sebagian; checksum juga menangkap kerusakan media sebelum restore dicoba |
| Retensi + offsite | simpan 3 rotasi terbaru, salin ke lokasi kedua | backup yang hanya ada di disk yang gagal; disk penuh karena rotasi tak terbatas |

The passphrase is written to a `600` file next to the archive *in the lab only*,
because a lab must be reproducible. In production the key belongs somewhere the
archive is not: a secret manager, a KMS, or at minimum a different host. A key
stored beside the ciphertext turns encryption into encoding.

## Three kinds of backup, and which one this lab makes

The module lists full, incremental and differential. PostgreSQL splits them
differently from MySQL:

- **Full** — `pg_dump` of the whole database. The lab's main artefact.
- **Differential** — in MySQL, "everything changed since the last full backup".
  The closest honest equivalent here is a table-scoped `--data-only` dump of the
  objects that changed. The harness adds five rows, dumps only
  `backup_lab.pendaftaran`, and shows the result is 2.8 KiB against the full
  backup's 6.8 KiB and contains no `data_karyawan` block.
- **Incremental** — PostgreSQL does not have one in `pg_dump`. Its mechanism is
  the write-ahead log plus `pg_basebackup`, i.e. point-in-time recovery. That
  needs `archive_mode = on` and a restart, so this lab does not pretend to
  demonstrate it; it is named here so the difference is not glossed over. A
  deployment that needs "restore to 14:32" needs WAL archiving, not more dumps.

## What a restore verifies

"Data berhasil dipulihkan" is not "the command exited 0". The harness compares:

1. **Sidik jari SHA-256** atas seluruh baris kedua tabel, terurut, dihitung
   sebelum backup dan sesudah restore — harus identik;
2. **jumlah baris** per tabel;
3. **integritas relasi** — nol baris `pendaftaran` tanpa `data_karyawan`;
4. **sequence** — `INSERT` baru setelah restore mendapat `id = 121`, bukan `1`,
   sehingga restore tidak menyiapkan tabrakan primary key untuk pemakaian
   berikutnya.

Point 4 is the failure the module's single-table scenario cannot show: a dump
restored without its sequence looks perfect until the first write.

## The remaining gap

The application's own archives (`modules/backup`) are `.tar.gz` objects in the
bucket, and they are **not encrypted at rest** — the bucket's access control is
the only thing protecting them. The lab's `seal`/`open` pair is the shape the
fix should take: a `BJBK1` header carrying `salt | iv | tag`, AES-256-GCM over
the gzipped archive, key derived from a secret that lives in the environment
rather than in the bucket. Doing it in the API means the archive never leaves
the process unsealed and the restore path verifies the tag before parsing.

Until that exists, the honest statement is: *database-level backups are secured;
application-level archives are access-controlled but not encrypted.*

## Verifying

```bash
docker compose -f docker/docker-compose.yml up -d cert-init postgres
node scripts/db-backup-lab.mjs
```

Exit code 0 means all 25 expectations held and all five of the module's
success indicators are met. Artefacts land in `.backups/lab/` (directories
`secure/` and `offsite/`), which is ignored by git — a lab that commits its
ciphertext is a lab that leaks it.
