# Encrypting the database connection

The lab in **MODUL VII** enables TLS on the DBMS and verifies that a client can
connect with it and not without it. This document is the same work applied to
this deployment, plus the half a server-side lab cannot show: the *client* has to
insist on encryption, and it has to verify who it is talking to.

| Concern | Where | Setting |
| --- | --- | --- |
| Certificates | `docker/postgres/generate-certs.sh` | CA, server and client PEMs |
| Server TLS | `docker/docker-compose.yml` (`postgres` command) | `ssl=on`, `ssl_cert_file`, … |
| Which transports a role may use | `docker/postgres/pg_hba.tls.conf` | `hostssl` / `hostnossl` |
| Client TLS policy | `packages/core/src/db/tls.ts` | `DATABASE_SSL_MODE` |
| Live verification | `GET /ready` | `databaseTls` block |
| End-to-end proof | `scripts/smoke-db-tls.mjs` | — |

## Why `REQUIRE SSL` has no PostgreSQL equivalent

MySQL puts the requirement on the account:

```sql
CREATE USER 'secure_user'@'%' IDENTIFIED BY 'Secure#123' REQUIRE SSL;
```

PostgreSQL has no such clause. The decision belongs to `pg_hba.conf`, and it is
made per connection from the **transport the client actually used**:

```
hostssl    all  secure_user  0.0.0.0/0  scram-sha-256   -- only over TLS
hostnossl  all  secure_user  0.0.0.0/0  reject          -- plaintext refused
```

That is a better tool, not a missing one. `REQUIRE SSL` is all-or-nothing; the
`hostssl` pair lets the same role be pinned to TLS from the network and still
connect over the trusted unix socket, which MySQL cannot express.

The trap is that `pg_hba.conf` is read top-down and the first match wins. A
single catching `host all all all trust` anywhere above the `hostnossl ... reject`
lines silently re-permits plaintext. Every permissive rule therefore needs its
explicit opposite, which is why `pg_hba.tls.conf` repeats each role twice.

## The client half

A server with `ssl = on` proves nothing about the connection. `pg`'s default is
libpq's `prefer`: encrypt if the server offers it, **fall back to plaintext if
not**. An attacker who can block the TLS handshake gets a downgraded connection
and the application never notices.

`DATABASE_SSL_MODE` closes that, and the ladder matches libpq's:

| Mode | Encrypts | Verifies the certificate | Protects against |
| --- | --- | --- | --- |
| `disable` | no | — | nothing |
| `require` | yes | no | passive sniffing |
| `verify-ca` | yes | chain | + a server with the wrong certificate |
| `verify-full` | yes | chain + hostname | + a MITM on the right network |

The default is `verify-full`. An unencrypted or unverified connection to the
database is treated as a defect rather than a configuration choice, so a
deployment has to opt *out* of encryption deliberately and visibly.

`verify-ca` and `verify-full` behave identically in Node, because its TLS layer
always checks the hostname once `rejectUnauthorized` is on. Both names are kept
so the deployment states which guarantee it believes it has.

Setting a verifying mode without a CA is an error, not a warning —
`loadDatabaseSsl` throws rather than letting node fall back to accepting any
certificate:

```
DATABASE_SSL_MODE=verify-full requires DATABASE_SSL_CA_FILE
```

## Generating the certificates

```bash
./docker/postgres/generate-certs.sh          # writes docker/postgres/certs/
docker compose -f docker/docker-compose.yml up --build
```

The keys are gitignored. `generate-certs.sh` adds the one extension the lab
module omits and a real server needs: a **Subject Alternative Name**. Modern
clients — `psql` included — verify the hostname they dial against the SAN and
reject a certificate that carries only a Common Name.

The private keys are written `600`. PostgreSQL refuses to start on a
group-readable `ssl_key_file`, and `cert-init` in the compose file exists to fix
the ownership, because a file generated on the host is owned by the developer
rather than by the container's `postgres` user.

## Generating them automatically

The `docker/docker-compose.prod.yml` stack does not require this step. Its
`cert-init` service stages the PEMs PostgreSQL and the API use, in this order of
precedence:

1. `<compose dir>/postgres/certs/` — certificates dropped there by an operator
   win, so a real CA from a secret manager can replace the generated one.
2. the `pgcerts` volume — whatever the previous deploy created.
3. generate a new CA and a server certificate.

The volume is the source of truth, and that is not a detail. A Dokploy deploy
clones the repository into a fresh directory, while the volume still holds the
CA the deployment has been using — every client, and PostgreSQL's own
certificate, was signed by it. Deciding "the directory is empty, so generate"
is what produced this failure:

```
API failed to start: Error: self-signed certificate in certificate chain
    at async runMigrations (…/packages/core/dist/db/migrate.js:19:5)
{ code: 'SELF_SIGNED_CERT_IN_CHAIN' }
```

The CA in the volume was replaced, the API started with the new one — but
PostgreSQL reads `ssl_cert_file` and `ssl_key_file` only when it starts, so the
running server kept presenting the previous certificate. The chain no longer
matched, and it would not have matched until postgres was recreated. Reusing the
volume makes a redeploy a no-op instead: certificates change only when an
operator changes them.

Generation is idempotent, and a partial set is completed rather than replaced:
if only the server certificate is missing, the existing CA — and its key — are
kept, so clients that already trust it keep working. The CA key is now stored in
the volume as well, which is what makes it recoverable after the clone directory
is discarded.

`cert-init` prints the SHA-256 fingerprint of the CA and of the server
certificate it staged. That number is the fastest way to confirm the cause of a
TLS failure:

```bash
docker compose -f docker/docker-compose.prod.yml logs cert-init
# CA     sha256: EF:1D:2A:…
# server sha256: EA:E5:1E:…

docker compose -f docker/docker-compose.prod.yml exec postgres \
  sh -c 'echo | openssl s_client -connect 127.0.0.1:5432 -starttls postgres 2>/dev/null \
    | openssl x509 -noout -fingerprint -sha256'
```

If the second fingerprint is not the `server` one from the first, postgres is
serving a certificate from a different CA — in practice, an older one:

```bash
docker compose -f docker/docker-compose.prod.yml up -d --force-recreate cert-init postgres
docker compose -f docker/docker-compose.prod.yml up -d api
```

The API logs the same summary at boot, so the fingerprint it pinned is in the
log even when the connection never succeeds:

```json
{"level":30,"name":"bootstrap","databaseTls":{"mode":"verify-full","guarantee":"encrypted, certificate and hostname verified","caFile":"/certs/ca-cert.pem","caFingerprint":"EF:1D:2A:…"},"msg":"database TLS policy"}
```

Replacing certificates on a running stack therefore needs postgres recreated
(`--force-recreate postgres`), not just a redeploy. The server certificate's SAN
must also include `postgres`, the name the API dials inside the compose network —
under `verify-full` a certificate without it is rejected with
`ERR_TLS_CERT_ALTNAME_INVALID`.

## Verifying it

Against a running stack:

```bash
docker compose -f docker/docker-compose.yml exec postgres \
  psql -U postgres -d app -c "SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
```

Or, as the lab does with `STATUS;` / "SSL: Cipher in use", ask the live session:

```
 ssl | version |         cipher
-----+---------+------------------------
 t   | TLSv1.3 | TLS_AES_256_GCM_SHA384
```

`GET /ready` reports the same thing for the API's own pool, and states the
guarantee rather than only the transport, so monitoring can tell `require` apart
from `verify-full`:

```json
{
  "status": "ready",
  "databaseTls": {
    "configuredMode": "verify-full",
    "guarantee": "encrypted, certificate and hostname verified",
    "ssl": true,
    "protocol": "TLSv1.3",
    "cipher": "TLS_AES_256_GCM_SHA384",
    "bits": 256
  }
}
```

The endpoint reads `pg_stat_ssl` for *the pool's own backend*, not a separate
probe, so it describes the connection the application really uses.

`scripts/smoke-db-tls.mjs` asserts all four behaviours end to end, including the
two that must fail:

```
PASS  verify-full: connects and the session is encrypted
PASS  require: connects, still encrypted, certificate not checked
PASS  verify-full with an unrelated CA: REFUSED
PASS  disable as "secure_user": server REFUSES plaintext (pg_hba hostnossl reject)
```

## Rotating a certificate

Replace the PEMs in `docker/postgres/certs/` and restart; nothing is baked into
an image. The API reads `DATABASE_SSL_CA_FILE` when it builds its pool, so a
restart is the whole procedure.

Two operational notes:

* Rotating the **CA** invalidates every server certificate signed by the old one.
  Replace the server certificate in the same window, or clients verifying against
  the pinned CA will refuse to connect — correctly.
* Adding a name or IP that clients dial requires regenerating the server
  certificate with an updated `SERVER_SAN`, because the SAN is what verification
  checks.

## What this does not cover

* **Redis.** `REDIS_URL` is still `redis://`; the cache is not encrypted. It
  holds rate-limit counters and short-lived codes, not credentials, but a
  deployment on an untrusted network should move to `rediss://` with the same
  certificate handling.
* **Mutual TLS for application traffic.** `DATABASE_SSL_CERT_FILE` and
  `DATABASE_SSL_KEY_FILE` are wired and the client certificate is generated, so
  certificate-based authentication can be turned on — but the deployment
  authenticates the application with SCRAM, and the client certificate is not
  required by `pg_hba.conf`.
* **Certificate revocation.** There is no CRL or OCSP check. A leaked server key
  is revoked by replacing the certificate, not by publishing a list.
