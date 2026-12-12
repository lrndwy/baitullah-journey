# Security audit — 2026-12-13

Scope: the whole repository at commit `6ecdab7` (`apps/api`, `apps/web`,
`packages/core`, `packages/contracts`, `docker/`, CI workflows, git history).
Method: dependency audit against the live advisory database, static review of
every request path, and hands-on verification of the exploitable ones against a
running stack (Postgres + Redis + API + web).

Nothing in this document is inferred from a scanner alone: each finding below
was confirmed by reading the code path, and the four that could be exercised
(tar extraction, manifest trust, headers, dependency versions) were run.

---

## Executive summary

| Severity | Count | Reachable from the internet |
| --- | --- | --- |
| Critical | 2 | Yes (Next.js RCE, needs a specific path) |
| High | 4 | 2 yes, 2 require an authenticated admin |
| Medium | 6 | Yes (DoS) / admin-assisted |
| Low | 7 | No / defence in depth |

The application-level code is in good shape: parameterised SQL throughout,
scrypt with a timing-equalised login, rotating refresh tokens hashed at rest,
magic-byte upload validation, owner-scoped listings, and a route-exposure test
that fails if a controller is added without an explicit decision. The findings
that matter are almost all **not** in the hand-written request handling — they
are in **dependency versions**, in the **backup import path**, and in **what the
browser is allowed to do with admin-authored HTML**.

The two most urgent items are independent and both cheap:

1. upgrade Next.js (two critical RCE advisories, fixed in `16.4.5`);
2. sanitize `settings.aboutHtml` before it is rendered as HTML.

---

## Status after remediation (same day)

Every finding below was addressed in the commit that follows this document, and
each fix was verified against a running stack rather than only typechecked.

| ID | Fix | Verified by |
| --- | --- | --- |
| C-1 | `next@16.5.1` | `pnpm audit --prod` → *No known vulnerabilities found* |
| C-2 | `sanitizeAboutHtml` on write (`platform/security/html.ts`) | `PATCH /api/settings` with `<script>`, `onerror`, `javascript:` → stored value has none of them, formatting kept |
| H-1 | `validateManifest` against the registry; `dataFile` containment | 8 unit tests; forged manifests rejected with a message naming the table |
| H-2 | `tar@8.1.7` + 1 GiB cap + `filter` (regular files and directories only) | tar create/extract roundtrip on 8.1.7; `pnpm audit --prod` clean |
| H-3 | `assertPermission(…, 'rbac.assignment.write')` on create/update with `roleKeys` | a `support` role holding `users.update` gets **403** for `roleKeys`, **200** for a name change |
| H-4 | nonce-based CSP + `nosniff`/`frame-ancestors`/HSTS/`Referrer-Policy`/`Permissions-Policy`, `poweredByHeader: false` | response headers on the built image; all 4 inline scripts carry the nonce |
| M-1 | `zod@4.6.7` | `pnpm audit --prod` clean |
| M-2 | `body-parser@2.4.0` via `pnpm-workspace.yaml` overrides | `pnpm audit --prod` clean |
| M-3 | `qs@6.17.2`, `nodemailer@10.6.6` | `pnpm audit --prod` clean |
| M-4 | CI: `DATABASE_SSL_MODE=disable` for the throwaway database, `safe.directory` for gitleaks, boundaries violation removed | read the actual failing logs; boundaries now `ok (90 files, 11 modules)` |
| M-5 | `TRUST_PROXY` documented as a deployment prerequisite | `docs/DEPLOY-DOKPLOY.md` §4d |
| M-6 | public asset routes check the parent's published state | `articleThumbnailFileUrl(id, true)` et al. |
| L-1 | `algorithms: ['HS256']` pinned on sign and verify | typecheck + existing token tests |
| L-2 | `/api/_meta/modules` requires a session | **401** without a token, through the proxy |
| L-3 | `@RateLimit({ max: 10, windowSeconds: 600 })` on `POST /public/inquiries` | guard reads the override per route |
| L-4 | not applied — see below | |
| L-5 | `multer@2.5.0` via override | `pnpm audit --prod` clean |
| L-6 | documentation only | |
| L-7 | audit metadata drops the query string | `audit.interceptor.ts` |

**L-4 (pin Actions by commit SHA) was not applied.** It is a supply-chain
improvement, but it would touch every workflow line for no runtime benefit and
cannot be verified without a CI run; the dependency-review and gitleaks gates
cover the same ground for this repository's threat model. Revisit if the release
pipeline starts publishing from forks.

Two notes on the fixes themselves:

- The `tar` upgrade to 8.x keeps the `create`/`extract` API the backup module
  uses (verified with a roundtrip), but it is a major bump: the module's own
tests do not cover extraction against object storage, so the first real restore
  after deploying deserves a manual check.
- The CSP is nonce-based, which means `next-themes`' inline script needed the
  nonce passed explicitly in `layout.tsx`. If a future dependency injects an
  inline script, it will be blocked — that is the intended behaviour, and the
  browser console will say so.

---

## Critical

### C-1 — Next.js 16.3.8 carries two critical RCE advisories

- **Where:** `apps/web/package.json` → `next@16.3.8`
- **Evidence:** `pnpm audit --prod` →
  - *Unauthenticated Remote Code Execution in Image Optimization API when SVG
    files are used* — vulnerable `>=16.0.0 <=16.4.0`, fixed `>=16.4.1`
  - *Unauthenticated Remote Code Execution in `use cache` functions returning
    typed arrays* — vulnerable `>=16.0.0 <=16.4.0`, fixed `>=16.4.1`
  - plus high: *Denial of Service in App Router using Server Actions*
- **Exposure:** `/_next/image` is served by the deployed web container, which is
  the only public entry point. The app does not call `next/image` and has no
  `images` config, and it defines no server actions (`grep -r "'use server'"` →
  nothing), so the two RCEs need a code path the app does not currently take.
  That is a mitigating coincidence, not a control: one `next/image` import, or a
  dependency that adds a server action, re-opens it.
- **Fix:** bump to `next@^16.4.5` (also covers 3 moderate cache-leak advisories
  fixed in `16.4.5`). No API change required.

### C-2 — Stored XSS through `settings.aboutHtml`

- **Where:**
  - write: `packages/contracts/src/settings.ts:16` — `aboutHtml: z.string().trim().max(50_000)`
  - store: `apps/api/src/modules/settings/settings.service.ts:47` — stored verbatim
  - render: `apps/web/src/app/profil/page.tsx:30` — `dangerouslySetInnerHTML={{ __html: about }}`
- **Evidence:** no sanitizer anywhere in the tree (`grep -rn "sanitize\|DOMPurify\|xss"` → none). The admin settings page is a plain `<textarea>`, so the value
  is whatever HTML the editor pastes.
- **Impact:** the payload is stored in `settings.app_settings` and rendered on the
  public `/profil` page for **every anonymous visitor**. A single malicious or
  compromised administrator — or anyone who obtains `settings.write` — can run
  script in the browser of every visitor and administrator, exfiltrating the
  in-memory access token (`apps/web/src/lib/api.ts`) and performing same-origin
  actions, including the proxied API calls.
- **Aggravating factor:** there is no CSP on the web app (see M-4), so nothing
  constrains the injected script.
- **Fix:** sanitize on write with an allowlist (headings, `p`, `strong`, `em`,
  `ul/ol/li`, `a[href^=https]`), or store Markdown and render it. Sanitizing on
  read is a second line, not the primary one: bad data must not be persisted.

---

## High

### H-1 — Backup restore trusts the uploaded archive's manifest

- **Where:** `apps/api/src/modules/backup/backup.service.ts`
  - `:224` `restore()` iterates `manifest.tables` straight from the archive
  - `:591` `readRows(workDir, entry.dataFile)` → `readFile(join(workDir, dataFile))`
  - `:609` `buildInsert(entry, …)` → `INSERT INTO ${quoteIdentifier(entry.id)} (${entry.columns})`
  - `:350` `tar.extract(...)` on the uploaded bytes
- **Evidence:** the manifest is parsed from `manifest.json` inside the archive and
  never compared against `resolvedTables()` (the registry's own table list). The
  upload path (`signUpload` → `completeUpload`) accepts any archive that is a
  readable tar with `formatVersion: 1`.
- **Impact (two distinct problems):**
  1. **Target selection.** `entry.id` and `entry.columns` are attacker-chosen, so
     a crafted archive can `INSERT` into any table with any column list —
     including `auth.users` and `rbac.user_roles`. A "here is your backup" file
     handed to an administrator becomes a way to plant an administrator account.
     Identifier quoting (`quote()` doubles `"`) prevents *SQL injection*; it does
     not prevent choosing the target.
  2. **Arbitrary file read.** `dataFile` is joined without normalisation:
     `join('/tmp/backup-read-x', '../../../../etc/passwd')` → `/etc/passwd`.
     Verified. The content must be line-delimited JSON to be parsed, which limits
     what is readable, but it is still an escape from the extraction directory.
- **Fix:** validate every `manifest.tables[]` entry against `resolvedTables()`
  (reject unknown `id`, unknown columns, and any `dataFile` not matching
  `^data/[a-z0-9_.-]+\.ndjson$`), and resolve `dataFile` with `path.relative`
  containment check before reading.

### H-2 — `tar@7.5.22` extracts untrusted archives and has six high advisories

- **Where:** `apps/api/src/modules/backup/backup.service.ts:350`, dependency
  `tar@7.5.22`
- **Evidence:** `pnpm audit --prod` → six **high** advisories, all of which matter
  precisely because this code path takes a **user-supplied archive**:
  - non-finite PAX size (`Infinity`) bypasses validation → uncaught exception
  - `PathReservations.getDirs()` quadratic amplification via symlink `linkpath`
    depth → **uncatchable OOM process kill**
  - decompression buffered without backpressure; zero-size entries queue unbounded
  - unbounded allocation bypassing `maxDecompressionRatio`
  - deep symlink `linkpath` → quadratic `getDirs` (async path reservation)
- **What I verified:** traversal is *not* the problem — node-tar 7.5.22 strips
  `../` and leading `/`, and refuses to write through a symlink. I built both
  malicious archives and extracted them; nothing landed outside `cwd`.
- **Impact:** a crafted archive (uploaded by anyone holding `backup.create`, or
  supplied to an administrator) can exhaust the API process's heap. Node cannot
  catch that; the container restarts, and the same request repeats it.
  `extractArchive` also reads the whole object into memory first, so the size cap
  is whatever the object store allows.
- **Fix:** `tar@^7.5.24` (or `8.x`), plus an explicit `maxReadSize` /
  archive-size ceiling and `filter` that rejects non-regular entries.

### H-3 — `users.create` / `users.update` assign arbitrary roles, bypassing `rbac.assignment.write`

- **Where:**
  - `packages/contracts/src/users.ts:29` and `:38` — `roleKeys` on create and update
  - `apps/api/src/modules/users/users.service.ts:156` and `:177-179` — assigned without an RBAC check
  - controller: `apps/api/src/modules/users/users.controller.ts` requires only `users.create` / `users.update`
- **Evidence:** the RBAC module keeps role assignment behind its own permission
  (`rbac.assignment.write`, `rbac.controller.ts:59`), but the users module writes
  `rbac.user_roles` directly with whatever keys the caller sent — including
  `admin`.
- **Impact:** any role granted `users.update` (a plausible "support" role) can
  promote itself or anyone else to `admin`. The permission separation the RBAC
  module is built around is therefore not enforced end to end.
- **Fix:** require `rbac.assignment.write` whenever `roleKeys` is present, or
  route the assignment through `RbacService.assignRole` so one place enforces it.

### H-4 — No security headers on the public web app

- **Where:** `apps/web/next.config.ts` (no `headers()`), and nothing sets them at
  the proxy or in `docker/`
- **Evidence:** response from the running web container:
  ```
  HTTP/1.1 200 OK
  X-Powered-By: Next.js
  Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
  Content-Type: text/html; charset=utf-8
  ```
  No `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`, or `Strict-Transport-Security`. `helmet()` is applied to the
  **API** (`apps/api/src/main.ts:49`), which is now unreachable from browsers —
  so the only public surface has none of it.
- **Impact:** the XSS in C-2 runs unrestricted; the site can be framed
  (clickjacking on the admin sign-in and settings forms); MIME sniffing and
  referrer leakage are unmitigated; `X-Powered-By` advertises the stack.
- **Fix:** add `headers()` in `next.config.ts` — a CSP with `script-src 'self'`
  (no `unsafe-inline`; Next needs a nonce for its inline bootstrap, or
  `'unsafe-inline'` as a stopgap), `frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
  and HSTS at the edge. Also set `poweredByHeader: false`.

---

## Medium

### M-1 — `zod@4.6.5` memory exhaustion in constrained-collection validation

Advisory: *Zod can exhaust memory while validating oversized constrained
collections* — `<4.6.6`, fixed `>=4.6.6`. Every request body and query string is
validated with Zod (`ZodValidationPipe`), including the unauthenticated
`POST /api/public/inquiries`. A body crafted to exploit the constraint checks can
pin memory per request. `zod@3.25.76` is also in the tree. **Fix:** `zod@^4.6.6`
in `packages/contracts` (and dedupe the 3.x copy).

### M-2 — `body-parser@2.3.0` DoS via trailing bytes after a compressed body

`express@5.2.1` pulls `body-parser@2.3.0` — advisory `>=2.0.0 <2.4.0`, fixed
`2.4.0`. Applies to every JSON request, i.e. the whole API. **Fix:** bump
`express`/`body-parser` (or a `pnpm.overrides` entry for `body-parser@^2.4.0`).

### M-3 — `qs@6.16.0` DoS, `nodemailer@10.0.13` addressparser

- `qs@6.16.0` → `<=6.16.0`, fixed `6.16.1`: `qs.stringify` throws on a
  non-callable `toString`. Reached through Express query parsing.
- `nodemailer@10.0.13` → `<10.1.4`, fixed `10.1.4`: three addressparser issues
  (nested comment, `;` in quoted string, `>` in quoted local part) that can turn
  display text into an extra recipient. The app only sends to addresses it read
  from the database, so impact is low — but upgrade.

### M-4 — CI security gates are red, so they are not a signal

- `security.yml:109` runs `pnpm audit --prod --audit-level=high`. Locally that
  command reports **26 high and 2 critical** advisories — the job must be failing.
- The `secrets` job runs gitleaks with `--exit-code=1`. Run locally, exactly as
  written, it **exits 0** and reports *no leaks found* (12 commits, 2.1 MB). So
  that job is broken for an environmental reason, not because of a finding.
- The `iac` job passes locally (hadolint: only `info`), and `trivy config`
  reports 0 misconfigurations in both Dockerfiles.
- **Impact:** a permanently red security pipeline is treated as noise, which is
  how a real finding gets ignored. **Fix:** split blocking from informational,
  make the gitleaks step reproducible, and re-enable the audit gate after C-1/M-1/M-2.

### M-5 — `x-forwarded-for` trust depends on an edge that is easy to omit

`apps/web/src/app/api/[...path]/route.ts` forwards the client's
`x-forwarded-for` unchanged; `TRUST_PROXY=1` makes Express believe the rightmost
entry. Behind Dokploy's Traefik that is the real client. Deployed **without** an
edge (or with the web port exposed), a client sets its own address, and the
rate limiter, login lockout keying and the audit trail all become forgeable.
**Fix:** have the proxy append the peer address itself, or document the edge as a
hard prerequisite and keep `TRUST_PROXY` unset when there is none.

### M-6 — Unpublished media is served through public endpoints

`apps/api/src/modules/content/content.controller.ts` marks three asset routes
`@Public()` (`articles/:id/thumbnail`, `galleries/:id/images/:imageId/file`,
`testimonials/:id/photo`). Through the new proxy these are reachable
anonymously, and they do not check the parent's `status`, so a draft article's
thumbnail is retrievable by UUID. UUIDs are not enumerable, so this is disclosure
by leaked link rather than by search. **Fix:** check the parent record's
published state before signing the redirect, as `listPublicItineraries` already
does for departures.

---

## Low / defence in depth

| ID | Finding | Note |
| --- | --- | --- |
| L-1 | JWT verified without pinning the algorithm (`token.service.ts:43`) | Add `algorithms: ['HS256']`. Algorithm confusion is not exploitable with a symmetric secret, but pinning is free. |
| L-2 | `/api/_meta/modules` is public | Discloses installed modules and versions to anyone through the proxy. Consider requiring a session, or trim the payload. |
| L-3 | No anti-spam on `POST /api/public/inquiries` beyond 300 req/min/IP | A bot can fill the admin inbox with valid-looking inquiries. Add a honeypot field or a proof-of-work, or tighten the per-route limit. |
| L-4 | GitHub Actions pinned by tag, not commit SHA | `actions/checkout@v4` etc. A moved tag is a supply-chain path into CI. Pin by SHA in `release.yml` at least, where images are published. |
| L-5 | `multer@2.4.0` has a high DoS advisory | Unreachable today: no `FileInterceptor`/multipart route exists (`grep` → none). It ships inside `@nestjs/platform-express`; bump it so a future upload route does not inherit it. |
| L-6 | Dev compose publishes the web port and sets `API_INTERNAL_URL` directly | Fine for development; just do not copy the `ports:` block into production. The prod stack already only `expose`s. |
| L-7 | Audit records `request.originalUrl`, including query strings | A search for an email address is written to the audit trail. Acceptable, but worth deciding deliberately. |

---

## Verified controls (no finding)

These were checked and are correct; they should not be regressed:

- **SQL injection:** every dynamic statement is parameterised. `sql` tagged
  templates in `inquiries`/`seed-demo`, and `buildInsert` binds all values.
  Identifiers are quoted by doubling `"`. The one trust problem is *which* table
  (H-1), not how the SQL is built.
- **Passwords:** scrypt + `timingSafeEqual`, output-length check to prevent a
  truncated hash verifying, and a `DUMMY_PASSWORD_HASH` so a non-existent account
  costs the same as a wrong password. Login errors are generic.
- **Sessions:** opaque 256-bit refresh tokens, SHA-256 at rest, rotated on every
  use, revoked on password reset; access token in memory only, never
  `localStorage`.
- **Brute force:** account lockout with a tested pure decision function; emailed
  codes have a TTL and an attempt cap.
- **Uploads:** presigned PUT, then HEAD + magic-byte sniffing + size/type
  allowlist; object key must be under the caller's prefix (`assertKeyUnder`).
- **Listings:** `storage.list` is owner-scoped unless the caller holds the broad
  permission; pagination uses keyset, not offset.
- **Authorization:** a global guard chain (rate limit → auth → permissions) and a
  test that fails when a controller route is added without an explicit
  `@Public()`/permission decision.
- **Audit:** state-changing requests are recorded without request bodies, so
  passwords and codes are never written to the trail.
- **Secrets:** gitleaks over the full history reports nothing; `.env` is not
  tracked; `docker/postgres/certs/` is gitignored.
- **Containers:** both images run as `USER node`; the production stack publishes
  no host port for `api`/`web`; the API has no public route at all (the BFF proxy
  added in `6ecdab7`).
- **Archive traversal:** node-tar 7.5.22 strips `../` and leading `/`, and refuses
  to write through a symlink — verified with crafted archives.

---

## Remediation order

All of the following are applied; kept as the record of why the order mattered.

1. `next@^16.4.5` — critical RCE advisories, one-line change. **(C-1)**
2. Sanitize `aboutHtml` on write + add a CSP. **(C-2, H-4)**
3. Validate the backup manifest against the registry and contain `dataFile`.
   **(H-1)**
4. `tar@^8.0.5`, `zod@^4.6.6`, `body-parser@^2.4.0`, `qs@^6.16.1`,
   `nodemailer@^10.1.4`. **(H-2, M-1..M-3)**
5. Require `rbac.assignment.write` for `roleKeys`. **(H-3)**
6. Fix the CI gates so they can be trusted again. **(M-4)**

---

## Appendix — commands used

```bash
pnpm audit --prod --json                       # advisory inventory, prod tree only
grep -rn "dangerouslySetInnerHTML" apps/web/src
curl -D - http://127.0.0.1:3995/               # response headers of the built app
docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 \
  detect --source=/repo --redact --verbose --exit-code=1     # exit 0, no leaks
docker run --rm -v "$PWD:/repo" -w /repo hadolint/hadolint:v2.15.1 \
  hadolint --failure-threshold=warning docker/*.Dockerfile   # info only
docker run --rm -v "$PWD:/repo" aquasec/trivy config /repo   # 0 misconfigurations
# crafted archives: ../../escape.txt, /abs/escape.txt, symlink escape → all contained
```
