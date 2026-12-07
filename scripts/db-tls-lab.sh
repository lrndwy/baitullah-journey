#!/usr/bin/env bash
#
# Reproducible harness for MODUL VII — Implementasi Enkripsi Koneksi Database.
#
#   ./scripts/db-tls-lab.sh            # create, configure, verify, tear down
#   ./scripts/db-tls-lab.sh --keep     # leave the cluster running for inspection
#
# A grader can run this from a clean checkout and get every result quoted in the
# report: certificates generated, TLS enabled on the server, two lab accounts
# with opposite transport policies, and the refusal of an unencrypted
# connection. Nothing is written inside the repository except the certificates
# (gitignored) and nothing is left running unless --keep is passed.
#
# It uses a *dedicated* cluster rather than the docker compose one on purpose:
# the module's demonstration requires a pg_hba.conf that pins a role to TLS, and
# rewriting the application cluster's rules would change how the app connects.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAB_DIR="${LAB_DIR:-/tmp/pg-tls-lab}"
PORT="${PORT:-55433}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

CERTS="$REPO/docker/postgres/certs"
PGDATA="$LAB_DIR/data"
LOGS="$LAB_DIR/logs"

SUPERUSER_PW="s3cret-lab-superuser"
SECURE_PW='Secure#2026Safe'
LABUSER_PW='LabUser#2026Safe'

step() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }

cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    printf '\ncluster left running: %s (port %s)\n' "$PGDATA" "$PORT"
    printf 'stop it with: pg_ctl -D %s stop\n' "$PGDATA"
    return
  fi
  pg_ctl -D "$PGDATA" stop -m fast >/dev/null 2>&1 || true
  printf '\ncluster stopped. data left in %s\n' "$LAB_DIR"
}
trap cleanup EXIT

# ── 1. Certificates ─────────────────────────────────────────────────────────
step "1. Generate SSL certificates (langkah 5.1)"
if [ ! -f "$CERTS/server-cert.pem" ]; then
  "$REPO/docker/postgres/generate-certs.sh"
else
  echo "certificates already present in $CERTS — reusing"
  /opt/homebrew/opt/openssl@3/bin/openssl x509 -in "$CERTS/server-cert.pem" \
    -noout -subject -ext subjectAltName 2>/dev/null || true
fi

# ── 2. A clean cluster ──────────────────────────────────────────────────────
step "2. Initdb a clean cluster on port $PORT"
rm -rf "$PGDATA" "$LOGS"
mkdir -p "$LOGS"
printf '%s\n' "$SUPERUSER_PW" > "$LAB_DIR/pwfile"
initdb -D "$PGDATA" -U postgres \
  --auth-local=trust --auth-host=scram-sha-256 \
  --pwfile="$LAB_DIR/pwfile" > "$LOGS/initdb.log" 2>&1
echo "initdb done"

# ── 3. Turn TLS on ──────────────────────────────────────────────────────────
step "3. Enable SSL on the server (langkah 5.2)"
cat >> "$PGDATA/postgresql.conf" <<EOF

# ── TLS lab (MODUL VII) ────────────────────────────────────────────────────
ssl = on
ssl_cert_file = '$CERTS/server-cert.pem'
ssl_key_file  = '$CERTS/server-key.pem'
ssl_ca_file   = '$CERTS/ca-cert.pem'
ssl_min_protocol_version = 'TLSv1.2'
password_encryption = 'scram-sha-256'
EOF

# The lab's pg_hba.conf: what plays the role of MySQL's `REQUIRE SSL`.
cp "$REPO/docker/postgres/pg_hba.tls.conf" "$PGDATA/pg_hba.conf"

pg_ctl -D "$PGDATA" -o "-p $PORT -k $LAB_DIR" -l "$LOGS/postgres.log" start
until pg_isready -h 127.0.0.1 -p "$PORT" -U postgres >/dev/null 2>&1; do sleep 0.5; done
echo "server up on 127.0.0.1:$PORT"

# ── 4. The two lab accounts ─────────────────────────────────────────────────
step "4. Create lab_user (plaintext allowed) and secure_user (TLS required)"
export PGPASSWORD="$SUPERUSER_PW"
psql -h 127.0.0.1 -p "$PORT" -U postgres -d postgres \
  -q -c "CREATE SCHEMA IF NOT EXISTS lab;" \
  -c "CREATE TABLE IF NOT EXISTS lab.jamaah (id serial primary key, nama text, nik text, nominal numeric(12,2));" \
  -c "INSERT INTO lab.jamaah (nama, nik, nominal) SELECT 'Ahmad Fauzi','3301011201990001',32500000 WHERE NOT EXISTS (SELECT 1 FROM lab.jamaah);" \
  -c "DO \$\$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='lab_user') THEN
          CREATE ROLE lab_user LOGIN PASSWORD '$LABUSER_PW';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='secure_user') THEN
          CREATE ROLE secure_user LOGIN PASSWORD '$SECURE_PW';
        END IF;
      END \$\$;" \
  -c "GRANT USAGE ON SCHEMA lab TO lab_user, secure_user;" \
  -c "GRANT SELECT ON lab.jamaah TO lab_user, secure_user;"
echo "accounts created"

# ── 5. Verify TLS is on ─────────────────────────────────────────────────────
step "5. Verify SSL is active (langkah 5.3)"
psql -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -c "SHOW ssl;" -c "SHOW ssl_cert_file;"

# ── 6. Which rule governs each role ─────────────────────────────────────────
step "6. pg_hba rules (the PostgreSQL equivalent of REQUIRE SSL)"
psql -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -c "
SELECT line_number, type, user_name, address, auth_method
FROM pg_hba_file_rules WHERE user_name && ARRAY['secure_user','lab_user'] ORDER BY line_number;"

# ── 7. The two connections ──────────────────────────────────────────────────
step "7. Test 1 — secure_user WITHOUT SSL (langkah 6, must FAIL)"
if PGPASSWORD="$SECURE_PW" psql "host=127.0.0.1 port=$PORT user=secure_user dbname=postgres sslmode=disable" \
     -tAc "select 1" 2>&1 | sed 's/^/    /'; then :; fi

step "8. Test 2 — secure_user WITH SSL (must SUCCEED)"
PGPASSWORD="$SECURE_PW" psql \
  "host=127.0.0.1 port=$PORT user=secure_user dbname=postgres sslmode=verify-full sslrootcert=$CERTS/ca-cert.pem" \
  -c "SELECT current_user, ssl, version, cipher, bits FROM pg_stat_ssl JOIN pg_stat_activity USING (pid) WHERE pid=pg_backend_pid();"

step "9. Comparison — lab_user over both transports"
printf '    plaintext: '
PGPASSWORD="$LABUSER_PW" psql "host=127.0.0.1 port=$PORT user=lab_user dbname=postgres sslmode=disable" \
  -tAc "SELECT 'ssl=' || ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()"
printf '    TLS      : '
PGPASSWORD="$LABUSER_PW" psql "host=127.0.0.1 port=$PORT user=lab_user dbname=postgres sslmode=require" \
  -tAc "SELECT 'ssl=' || ssl || ' ' || version FROM pg_stat_ssl WHERE pid=pg_backend_pid()"

# ── 10. The application's own client ────────────────────────────────────────
step "10. The application client (@app/core) against this cluster"
DATABASE_URL="postgres://postgres:$SUPERUSER_PW@127.0.0.1:$PORT/postgres" \
DATABASE_SSL_PINNED_URL="postgres://secure_user:${SECURE_PW//#/%23}@127.0.0.1:$PORT/postgres" \
DATABASE_SSL_MODE=verify-full \
DATABASE_SSL_CA_FILE="$CERTS/ca-cert.pem" \
node "$REPO/scripts/smoke-db-tls.mjs"

printf '\n\033[1mLaba selesai.\033[0m\n'
