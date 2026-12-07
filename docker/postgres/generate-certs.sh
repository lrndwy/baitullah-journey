#!/usr/bin/env bash
#
# Generate the CA, server and client certificates the PostgreSQL cluster uses to
# encrypt client connections (MODUL VII — Implementasi Enkripsi Koneksi Database).
#
#   ./docker/postgres/generate-certs.sh [output-dir]
#
# The counterpart of `openssl genrsa` / `openssl req` / `openssl x509` in the lab
# module, with the two additions a real server needs and the module omits:
#
#   1. a Subject Alternative Name extension. PostgreSQL clients verify the
#      hostname they dial against the certificate, and a certificate with only a
#      Common Name is rejected by every modern client — including `psql`.
#   2. a separate client certificate, so mutual TLS can be demonstrated.
#
# Private keys are written with mode 600, which is what the PostgreSQL server
# requires of `ssl_key_file` (it refuses to start on a group- or world-readable
# key). This directory is gitignored: keys are generated per deployment, never
# committed.
set -euo pipefail

OUT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/certs"
[ $# -ge 1 ] && OUT="$1"

# Prefer a real OpenSSL 3.x: `-copy_extensions` and `-addext` are not available
# in the LibreSSL that ships with macOS.
if [ -x /opt/homebrew/opt/openssl@3/bin/openssl ]; then
  OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl
elif [ -x /usr/local/opt/openssl@3/bin/openssl ]; then
  OPENSSL=/usr/local/opt/openssl@3/bin/openssl
else
  OPENSSL=openssl
fi

CA_DAYS="${CA_DAYS:-3650}"
CERT_DAYS="${CERT_DAYS:-3650}"
CA_CN="${CA_CN:-Baitullah Journey Lab CA}"
SERVER_CN="${SERVER_CN:-pg-tls-lab}"
# Every name a client may legitimately dial must be listed here, or the
# certificate is rejected even though it is signed by the right CA. `postgres`
# is the compose service name: the API dials `postgres:5432`, and `verify-full`
# compares exactly that string against this list. Omitting it is the most common
# way a correct TLS setup fails in a container network — the error is
# ERR_TLS_CERT_ALTNAME_INVALID, and it is the verification doing its job.
SERVER_SAN="${SERVER_SAN:-DNS:localhost,DNS:postgres,DNS:pg-tls-lab,IP:127.0.0.1,IP:::1}"
CLIENT_CN="${CLIENT_CN:-secure_user}"

mkdir -p "$OUT"
cd "$OUT"

echo "== OpenSSL =="
"$OPENSSL" version

# ── 1. Certificate authority ────────────────────────────────────────────────
# The module's `openssl genrsa 2048 > ca-key.pem` + `openssl req -new -x509`.
if [ -f ca-cert.pem ] && [ -f ca-key.pem ]; then
  echo "-- CA already present, reusing ca-cert.pem"
else
  "$OPENSSL" genrsa -out ca-key.pem 4096
  "$OPENSSL" req -new -x509 -nodes -days "$CA_DAYS" \
    -key ca-key.pem \
    -out ca-cert.pem \
    -subj "/C=ID/O=Baitullah Journey/CN=${CA_CN}" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"
  echo "-- CA created"
fi

# ── 2. Server certificate ───────────────────────────────────────────────────
# The module's `openssl req -newkey rsa:2048 ...` + `openssl x509 -req ...`.
"$OPENSSL" genrsa -out server-key.pem 2048
"$OPENSSL" req -new \
  -key server-key.pem \
  -out server-req.pem \
  -subj "/C=ID/O=Baitullah Journey/CN=${SERVER_CN}" \
  -addext "subjectAltName=${SERVER_SAN}" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth"
"$OPENSSL" x509 -req -in server-req.pem -days "$CERT_DAYS" \
  -CA ca-cert.pem -CAkey ca-key.pem -set_serial 01 \
  -copy_extensions copy \
  -out server-cert.pem
echo "-- server certificate created (SAN: ${SERVER_SAN})"

# ── 3. Client certificate ───────────────────────────────────────────────────
# Not in the module. Needed for the certificate-based authentication path of
# MODUL VI's theory section, which a password-only lab cannot demonstrate.
"$OPENSSL" genrsa -out client-key.pem 2048
"$OPENSSL" req -new \
  -key client-key.pem \
  -out client-req.pem \
  -subj "/C=ID/O=Baitullah Journey/CN=${CLIENT_CN}" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=clientAuth"
"$OPENSSL" x509 -req -in client-req.pem -days "$CERT_DAYS" \
  -CA ca-cert.pem -CAkey ca-key.pem -set_serial 02 \
  -copy_extensions copy \
  -out client-cert.pem
echo "-- client certificate created (CN: ${CLIENT_CN})"

# ── 4. Permissions ──────────────────────────────────────────────────────────
# 600 on the keys: PostgreSQL refuses a world-readable `ssl_key_file` outright.
chmod 600 ca-key.pem server-key.pem client-key.pem
chmod 644 ca-cert.pem server-cert.pem client-cert.pem server-req.pem client-req.pem

# ── 5. Verify the chain ─────────────────────────────────────────────────────
echo
echo "== Certificate chain =="
"$OPENSSL" verify -CAfile ca-cert.pem server-cert.pem
"$OPENSSL" verify -CAfile ca-cert.pem client-cert.pem

echo
echo "== Server certificate =="
"$OPENSSL" x509 -in server-cert.pem -noout -subject -issuer -dates -ext subjectAltName

echo
echo "Certificates written to $OUT"
