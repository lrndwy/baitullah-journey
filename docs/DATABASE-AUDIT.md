# Audit trail and database logging

**MODUL VIII** asks for a database that records what its users do: who logged
in, which queries ran, when, and which access was refused. The module's scenario
is a server with no logging at all; this document is that lab applied to this
deployment, plus the half a DBMS-only lab cannot show — the application already
keeps its own trail, and the two tell one story from two vantage points.

| Concern | Where | Setting |
| --- | --- | --- |
| Statement logging (general log) | `docker/docker-compose.yml` (`postgres` command) | `log_statement = all` |
| Login / logout trail | same | `log_connections`, `log_disconnections` |
| Log destination | same | `logging_collector`, `log_directory`, `log_filename` |
| Who / when / from where | same | `log_line_prefix = %m [%p] user=%u db=%d app=%a client=%h` |
| Refused access and errors | same | `log_min_messages = warning`, `log_min_error_statement = error` |
| Table, accounts, verification queries | `docker/postgres/audit-lab.sql` | `audit_lab.transaksi`, role `user1` |
| Analysis rules | `packages/core/src/audit/log-analysis.ts` | `classifyStatement`, `analyzePostgresLog` |
| End-to-end proof | `scripts/db-audit-lab.mjs` | 16 expectations |
| Application-level trail | `platform/audit` + `modules/audit` | `audit.audit_logs` |

## The four log types, mapped

The module lists four kinds of DBMS log. PostgreSQL does not split them into
separate files; one server log carries all of them, and each kind is a setting.

| Module (MySQL) | PostgreSQL | Where it is configured here |
| --- | --- | --- |
| General log — every query | `log_statement = all` | compose `postgres` command |
| Error log | `log_min_messages`, `log_min_error_statement` | same |
| Binary log — replication/recovery | write-ahead log (WAL) | on by default; not touched by this lab |
| Audit log — user activity | statement log + connection log + `log_line_prefix` | same |

The fourth row is the important one. MySQL's `audit_log` plugin is a separate
component; PostgreSQL's equivalent is the *combination* of a statement log and a
prefix rich enough to attribute each line. A statement with no user, database
and client address is not an audit record — it is just text.

## What the prefix buys

```
%m [%p] user=%u db=%d app=%a client=%h
```

Every line therefore answers four questions without further joins:

```
2026-11-23 16:40:12.385 UTC [46] user=user1 db=app app=[unknown] client=192.168.117.1 LOG:  execute <unnamed>: INSERT INTO audit_lab.transaksi (...) VALUES ($1,$2,$3)
2026-11-23 16:40:12.385 UTC [46] user=user1 db=app app=[unknown] client=192.168.117.1 DETAIL:  Parameters: $1 = 'Andi', $2 = '100000', $3 = '2026-01-01'
```

- **when** — `%m`, with milliseconds
- **who** — `user=%u`
- **which database** — `db=%d`
- **from where** — `client=%h`, the address the connection came from

One subtlety worth stating because it changes the parser: application traffic
does **not** arrive as `statement:`. A parameterised query goes through the
extended protocol and is logged as `execute <unnamed>: <sql>` with the bound
values on the following `DETAIL: Parameters:` line. Analysing only `statement:`
would silently skip every query a real application sends, which is why
`log-analysis.ts` reads both.

## Where the file is

`logging_collector = on` writes to `$PGDATA/log/postgresql-YYYY-MM-DD.log`
inside the container. The module's step 5.4 (`SHOW VARIABLES LIKE 'general_log_file'`)
maps onto `pg_current_logfile()`:

```sql
SELECT pg_current_logfile();   -- log/postgresql-2026-11-23.log
```

Reading it, from the host:

```bash
docker exec baitullah-journey-postgres-1 \
  tail -f /var/lib/postgresql/data/log/postgresql-$(date +%F).log
```

or through SQL, which needs no shell access (superuser only):

```sql
SELECT pg_read_file(pg_current_logfile());
```

## What counts as suspicious

`classifyStatement` grades every statement and only ever escalates, so the
first matching rule wins:

| Severity | Triggers |
| --- | --- |
| `suspicious` | `DROP`/`TRUNCATE`, `ALTER SYSTEM`, `DELETE`/`UPDATE` with no `WHERE`, and injection signatures (`OR 1=1`, `UNION SELECT`, `;--`, `COPY ... FROM PROGRAM`) |
| `sensitive` | `GRANT`/`REVOKE`, `CREATE`/`ALTER ROLE`, `ALTER TABLE`, reads of `pg_authid`/`pg_shadow`, and ordinary writes |
| `normal` | reads and everything else |

`analyzePostgresLog` also reports, separately: every **authentication failure**
(`FATAL: password authentication failed`) and every **refused access**
(`must be owner of table ...`, `permission denied`). Refusal is not the absence
of an event — the module counts it as its own category, and so does this.

## Why an ordinary account cannot drop the table

`user1` is granted DML (`SELECT/INSERT/UPDATE/DELETE`) and never ownership. The
module's test case `DROP TABLE transaksi` therefore fails with
`42501 must be owner of table transaksi` — and that failure is exactly the
evidence the lab wants. Both the attempt and the refusal are in the log:

```
LOG:  statement: DROP TABLE audit_lab.transaksi;
ERROR:  must be owner of table transaksi
```

Keeping ownership away from the application account is the database-side
version of least privilege: the log records the attempt, and the privilege
model is what makes the attempt fail rather than succeed.

## The audit plugin (module step 5.8)

MySQL's `INSTALL PLUGIN audit_log SONAME 'audit_log.so'` has no drop-in here:

- `pgaudit` is the direct equivalent, but it is **not packaged** in the Alpine
  image this project runs (`postgres:17-alpine`), so `INSTALL` would need a
  from-source build. It is left out rather than half-installed.
- The module marks this step **optional**. Everything it is meant to achieve —
  who did what, when, and from where — is already produced by
  `log_statement = all` plus connection logging and the prefix above.

`pgaudit` remains worth adding where per-role, per-object auditing is required
(session vs object modes). It would let `log_statement` return to `none` in
production while still auditing the tables that matter.

## Cost, retention, and what to turn off in production

`log_statement = all` is a **lab and development** setting. It is deliberately
verbose: every statement, with parameters, on every connection. In production
that is both a disk cost and an information-disclosure surface — parameter
values can contain personal data.

- Development: as configured here, so the lab and the harness work.
- Production: set `log_statement = none` (or `ddl`) and keep `log_connections`,
  `log_disconnections`, `log_min_duration_statement`, and `pgaudit` for the
  objects that need it. Retention is a policy decision, not a default: rotate
  (`log_rotation_age`) and archive, and never let the log share a volume with
  the data it describes.

## The application's own trail

The DBMS log is the server's view. The API records a second, structured view in
`audit.audit_logs` — the same events, but attributed to a *user* and shaped for
a viewer: `action`, `actorEmail`, `status`, `ip` (normalised to IPv4), and the
request id that ties a line to the request that produced it.

The two are complementary, not redundant:

| Question | DBMS log | Application trail |
| --- | --- | --- |
| Which SQL ran? | yes, verbatim | no (recorded as an action) |
| Which *user* did it? | the DB account | the signed-in email |
| Business meaning? | no | yes (`backup.create`, `auth.login.locked`) |
| Survives an app bug? | yes | may not |
| Readable without shell access? | no | yes, at `/admin/audit` |

A refused action shows up in both: `must be owner` in the server log, and a
`status: failure` row in the viewer. The lab harness asserts against the server
log; the report also shows the application view for the same reason.

## Verifying

```bash
node scripts/db-audit-lab.mjs
```

The harness enables nothing itself — it *checks* that logging is on, runs the
module's activities (read, write, failed login, refused `DROP`, successful
destructive statement), reads the log back, analyses it, and fails if any of its
16 expectations did not hold. The detection rules are unit-tested in
`packages/core/src/audit/log-analysis.test.ts`.
