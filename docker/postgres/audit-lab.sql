-- ─────────────────────────────────────────────────────────────────────────────
-- Table, accounts and verification queries for the audit-trail lab (MODUL VIII).
--
-- Run as a superuser against the application database:
--   docker exec -i baitullah-journey-postgres-1 \
--     psql -U postgres -d app -f - < docker/postgres/audit-lab.sql
--
-- The module's scenario is a database that logs nothing. The two roles are the
-- comparison the practicum wants:
--   user1       — an ordinary application account. It may read and write rows,
--                 but it does NOT own the table, so a DROP is refused. The
--                 refusal is the point: "akses yang ditolak" must be auditable.
--   postgres    — the owner/superuser, used to show a successful sensitive DDL.
--
-- Nothing here sets a password policy of its own; `user1` meets MODUL VI's
-- STRONG policy so this lab measures logging, not password strength.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. A table worth protecting ----------------------------------------------
CREATE SCHEMA IF NOT EXISTS audit_lab;

CREATE TABLE IF NOT EXISTS audit_lab.transaksi (
  id         serial PRIMARY KEY,
  nama       text         NOT NULL,
  jumlah     numeric(14,2) NOT NULL,
  tanggal    date         NOT NULL,
  created_at timestamptz  NOT NULL DEFAULT now()
);

-- A sacrificial table for the "suspicious DDL" step. It exists only to be
-- dropped, so the log has one successful, clearly destructive statement.
CREATE TABLE IF NOT EXISTS audit_lab.sementara (
  id    serial PRIMARY KEY,
  isi   text NOT NULL
);

-- 2. The ordinary application account --------------------------------------
--    `LOGIN` is PostgreSQL's account-enabled bit. Grants are deliberately
--    DML-only: SELECT/INSERT/UPDATE/DELETE, never ownership, so a dropped
--    table by this account is rejected and recorded.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'user1') THEN
    CREATE ROLE user1 LOGIN PASSWORD 'User1#2026Safe';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA audit_lab TO user1;
GRANT SELECT, INSERT, UPDATE, DELETE ON audit_lab.transaksi TO user1;
GRANT SELECT, INSERT, UPDATE, DELETE ON audit_lab.sementara TO user1;
GRANT USAGE, SELECT ON SEQUENCE audit_lab.transaksi_id_seq TO user1;
GRANT USAGE, SELECT ON SEQUENCE audit_lab.sementara_id_seq TO user1;

-- 3. Is logging on? ---------------------------------------------------------
--    The module's `SHOW VARIABLES LIKE 'general_log'` maps onto pg_settings.
--    `log_statement = all` is the general log; `log_connections` is the login
--    trail; `logging_collector` is what makes the lines land in a file.
SELECT name, setting
FROM pg_settings
WHERE name IN (
  'log_statement',
  'log_connections',
  'log_disconnections',
  'logging_collector',
  'log_directory',
  'log_filename',
  'log_line_prefix'
)
ORDER BY name;

-- 4. Where the log file lives ----------------------------------------------
--    Absolute path of the active log file inside the container, ready for
--    `tail -f`. The module's step 5.4 in one query.
SELECT pg_current_logfile() AS log_file;

-- 5. What is already recorded ----------------------------------------------
--    Application-level trail written by the API. The DBMS log and this table
--    are two layers of the same story: one is the server's view, the other is
--    the application's view (who, from which IPv4, doing which action).
SELECT action, actor_type, status, ip, occurred_at
FROM audit.audit_logs
ORDER BY occurred_at DESC
LIMIT 5;
