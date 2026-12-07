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
`cert-init` service generates a CA and a server certificate into
`<compose dir>/postgres/certs/` when that directory is empty, then stages them
in the volume PostgreSQL reads. That directory is gitignored — it is generated
per deployment — so a fresh clone never has certificates in it, and a `cp` from
an empty directory is what used to fail the deploy with `exit 1`.

Generation is idempotent: a second deploy finds the PEMs and reuses them, so the
CA does not change under clients that already trust it. Drop your own
`ca-cert.pem`, `server-cert.pem` and `server-key.pem` into that directory and
they take precedence over generation. The server certificate's SAN must still
include `postgres`, the name the API dials inside the compose network — under
`verify-full` a certificate without it is rejected with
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
