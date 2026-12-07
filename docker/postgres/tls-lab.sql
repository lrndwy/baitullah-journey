-- ─────────────────────────────────────────────────────────────────────────────
-- Accounts and verification queries for the TLS lab (MODUL VII).
--
-- Run as a superuser against a cluster with SSL enabled:
--   psql -h localhost -U postgres -d postgres -f docker/postgres/tls-lab.sql
--
-- The two accounts are the comparison the module asks for:
--   lab_user     — may connect with or without TLS (the "before" state)
--   secure_user  — pinned to TLS by pg_hba.tls.conf (the "after" state)
--
-- Unlike MySQL's `REQUIRE SSL`, nothing on the role marks it as mandatory.
-- PostgreSQL decides per connection, in pg_hba.conf, on the transport used.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. The two lab accounts --------------------------------------------------
--    `LOGIN` is PostgreSQL's account-enabled bit; a role without it cannot open
--    a session at all. Both passwords meet MODUL VI's STRONG policy on purpose,
--    so this lab tests transport encryption and not password strength.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lab_user') THEN
    CREATE ROLE lab_user LOGIN PASSWORD 'LabUser#2026Safe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'secure_user') THEN
    CREATE ROLE secure_user LOGIN PASSWORD 'Secure#2026Safe';
  END IF;
END
$$;

-- 2. A table worth protecting ----------------------------------------------
--    Sending a real row makes the capture demonstration meaningful: the bytes
--    on the wire differ between the two users because one of them is encrypted.
CREATE SCHEMA IF NOT EXISTS lab;
GRANT USAGE ON SCHEMA lab TO lab_user, secure_user;

CREATE TABLE IF NOT EXISTS lab.jamaah (
  id          serial PRIMARY KEY,
  nama        text        NOT NULL,
  nik         text        NOT NULL,
  nominal     numeric(12,2) NOT NULL
);
GRANT SELECT ON lab.jamaah TO lab_user, secure_user;

INSERT INTO lab.jamaah (nama, nik, nominal)
SELECT 'Ahmad Fauzi', '3301011201990001', 32500000
WHERE NOT EXISTS (SELECT 1 FROM lab.jamaah);

-- 3. Server TLS status ------------------------------------------------------
--    The module's `SHOW VARIABLES LIKE '%ssl%'` equivalent. `ssl = on` plus a
--    non-empty `ssl_cert_file` is what "TLS is enabled" means here.
SHOW ssl;
SHOW ssl_cert_file;
SHOW ssl_key_file;
SHOW ssl_ca_file;
SHOW ssl_min_protocol_version;
SHOW ssl_ciphers;

-- 4. Which rule governs each role ------------------------------------------
--    pg_hba_file_rules reports the parsed pg_hba.conf with line numbers, which
--    is how you prove the `hostssl` pinning actually took effect.
SELECT
  line_number,
  type,
  database,
  user_name,
  address,
  auth_method,
  error
FROM pg_hba_file_rules
ORDER BY line_number;

-- 5. Certificate in use (server side) --------------------------------------
--    The server's own view of the certificate it presents. ssl_cert_file is
--    configured; this shows the negotiated protocol and cipher of the current
--    session when connected over TLS.
SELECT ssl, version, cipher, bits,
       client_dn, client_serial
FROM pg_stat_ssl
WHERE pid = pg_backend_pid();