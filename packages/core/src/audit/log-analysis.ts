/**
 * Reading a PostgreSQL server log the way the audit-trail practicum asks for:
 * turn lines into records, then decide which statements deserve an operator's
 * attention (MODUL VIII — Konfigurasi Audit Trail dan Logging Database).
 *
 * The parsing is deliberately format-pinned to the `log_line_prefix` the lab
 * sets:
 *
 *   %m [%p] user=%u db=%d app=%a client=%h
 *
 * A different prefix means a different parser; pretending otherwise would make
 * the analysis silently wrong, which is worse than failing loudly.
 *
 * Everything here is pure: text in, findings out. No filesystem, no socket, so
 * the detection rules can be tested against strings an attacker would send.
 */
export type StatementSeverity = 'normal' | 'sensitive' | 'suspicious'

export interface StatementAssessment {
  severity: StatementSeverity
  /** Why it was classified this way, for the operator reading the report. */
  reasons: string[]
}

export type LogLineKind =
  | 'statement'
  | 'connection'
  | 'disconnection'
  | 'authentication_failure'
  | 'denied'
  | 'error'
  | 'other'

export interface ParsedLogLine {
  raw: string
  occurredAt: string | null
  pid: string | null
  user: string | null
  database: string | null
  application: string | null
  client: string | null
  level: string | null
  kind: LogLineKind
  message: string
}

export interface AssessedStatement {
  line: ParsedLogLine
  assessment: StatementAssessment
}

export interface AuditSummary {
  entries: ParsedLogLine[]
  statements: AssessedStatement[]
  authenticationFailures: ParsedLogLine[]
  deniedAccess: ParsedLogLine[]
  /** Statements whose assessment is `suspicious`, worst first. */
  suspicious: AssessedStatement[]
  /** Distinct users seen, in first-seen order. */
  users: string[]
  /** Distinct client addresses seen, in first-seen order. */
  clients: string[]
}

/**
 * `%m [%p] user=%u db=%d app=%a client=%h LOG:  statement: SELECT ...`
 *
 * `%a` may be empty (a client that never set `application_name`), which is why
 * the capture is `\S*` and the next token is anchored by its `client=` prefix.
 */
const LINE_PATTERN =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \S+) \[(\d+)\] user=(\S+) db=(\S+) app=(\S*) client=(\S+) ([A-Z]+):\s+(.*)$/

/**
 * Label that introduces a statement. Application traffic arrives one of two
 * ways, and both must be read:
 *
 *   statement: SELECT ...                     (simple protocol, no parameters)
 *   execute <unnamed>: INSERT ... ($1,$2,$3)  (extended protocol, parameters)
 *
 * Ignoring `execute` would blind the analysis to exactly the queries a real
 * application sends, which all carry parameters.
 */
const STATEMENT_LABEL = /^(?:statement|execute\s+[^:\n]*):\s*([\s\S]*)$/i

/**
 * Labels that continue the record above them. PostgreSQL repeats the log line
 * prefix on these, so they arrive as ordinary-looking lines and must be folded
 * back into their parent — a `STATEMENT:` under an ERROR is the statement that
 * *caused* it, not a new statement to analyse on its own.
 */
const CONTINUATION_LEVELS = new Set(['DETAIL', 'STATEMENT', 'HINT', 'CONTEXT', 'QUERY'])

/**
 * Classifies one SQL statement. The order of the checks is the order of
 * severity: the first rule that matches wins, so a `DELETE` without `WHERE`
 * reports the missing predicate rather than the generic data-change reason.
 */
export function classifyStatement(statement: string): StatementAssessment {
  const sql = statement.trim()

  // 1. Signatures an attacker sends, not an application.
  if (/\bor\s+1\s*=\s*1\b/i.test(sql) || /\bunion\s+select\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['possible SQL injection (tautology/UNION)'] }
  }
  if (/;\s*--/.test(sql) || /\/\*.*\*\//.test(sql)) {
    return { severity: 'suspicious', reasons: ['possible SQL injection (comment termination)'] }
  }
  if (/\bcopy\b[\s\S]*\bfrom\s+program\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['COPY FROM PROGRAM (shell execution)'] }
  }

  // 2. Destructive DDL — the module's own `DROP TABLE transaksi` example.
  if (/\bdrop\s+(table|database|schema|role|user|index|function)\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['destructive DDL (DROP)'] }
  }
  if (/\btruncate\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['destructive DDL (TRUNCATE)'] }
  }
  if (/^\s*alter\s+system\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['server-wide configuration change'] }
  }

  // 3. Mass data change — no predicate to bound the damage.
  if (/\bdelete\s+from\b/i.test(sql) && !/\bwhere\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['mass DELETE without WHERE'] }
  }
  if (/\bupdate\b/i.test(sql) && /\bset\b/i.test(sql) && !/\bwhere\b/i.test(sql)) {
    return { severity: 'suspicious', reasons: ['mass UPDATE without WHERE'] }
  }

  // 4. Privilege and account changes.
  if (/\b(grant|revoke)\b/i.test(sql)) {
    return { severity: 'sensitive', reasons: ['privilege change (GRANT/REVOKE)'] }
  }
  if (/\bcreate\s+(role|user)\b/i.test(sql) || /\balter\s+(role|user)\b/i.test(sql)) {
    return { severity: 'sensitive', reasons: ['account change (CREATE/ALTER ROLE)'] }
  }
  if (/\balter\s+table\b/i.test(sql)) {
    return { severity: 'sensitive', reasons: ['schema change (ALTER TABLE)'] }
  }

  // 5. Reading the credential catalogs.
  if (/\b(pg_authid|pg_shadow|pg_user_mapping)\b/i.test(sql)) {
    return { severity: 'sensitive', reasons: ['credential catalog access (pg_authid/pg_shadow)'] }
  }

  // 6. Ordinary writes, then everything else.
  if (/\b(insert|update|delete|merge)\b/i.test(sql)) {
    return { severity: 'sensitive', reasons: ['data modification'] }
  }

  return { severity: 'normal', reasons: [] }
}

export function isSuspicious(assessment: StatementAssessment): boolean {
  return assessment.severity === 'suspicious'
}

/**
 * Turns the collected log text into records. Lines that carry the prefix start
 * a record; a `STATEMENT:` continuation is attached to the record above it so
 * the statement that *caused* an error is not analysed as if it stood alone.
 */
export function parsePostgresLog(text: string): ParsedLogLine[] {
  const entries: ParsedLogLine[] = []

  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue

    const match = LINE_PATTERN.exec(raw)
    if (match) {
      const [, occurredAt, pid, user, database, application, client, level, message] = match
      const previous = entries[entries.length - 1]
      if (level && CONTINUATION_LEVELS.has(level) && previous) {
        previous.message += `\n${level}: ${message ?? ''}`
        previous.raw += `\n${raw}`
        continue
      }
      entries.push({
        raw,
        occurredAt: occurredAt ?? null,
        pid: pid ?? null,
        user: user ?? null,
        database: database ?? null,
        application: application ?? null,
        client: client ?? null,
        level: level ?? null,
        kind: kindOf(message ?? ''),
        message: message ?? '',
      })
      continue
    }

    // No prefix at all: the tail of a multi-line statement, or a DETAIL line
    // that the server emitted without repeating the prefix. Either way it
    // belongs to the record above, not to a new one.
    const previous = entries[entries.length - 1]
    if (previous) {
      previous.message += `\n${raw}`
      previous.raw += `\n${raw}`
    }
  }

  return entries
}

function kindOf(message: string): LogLineKind {
  if (/password authentication failed|authentication failed for user/i.test(message)) {
    return 'authentication_failure'
  }
  if (/^\s*statement:/i.test(message)) return 'statement'
  if (/^\s*execute\s+[^:\n]*:/i.test(message)) return 'statement'
  if (/^\s*connection (authorized|received|authenticated)/i.test(message)) return 'connection'
  if (/^\s*disconnection:/i.test(message)) return 'disconnection'
  if (/permission denied|must be owner|insufficient privilege/i.test(message)) return 'denied'
  if (/^[A-Z]/.test(message) && /error|fatal|panic/i.test(message.slice(0, 40))) return 'error'
  return 'other'
}

/**
 * The SQL inside a `statement:` / `execute` line, with the label stripped and
 * any `DETAIL:` continuation removed — parameter values belong to the record,
 * not to the statement text a classifier reasons about.
 */
export function statementOf(line: ParsedLogLine): string | null {
  const match = STATEMENT_LABEL.exec(line.message.trim())
  if (!match) return null
  return (match[1] ?? '')
    .split('\n')
    .filter((part) => !/^\s*(DETAIL|HINT|CONTEXT|QUERY):/i.test(part))
    .join('\n')
    .trim()
}

/**
 * The operator-facing summary: what was run, by whom, from where — and which of
 * it is worth opening. Also the shape the lab harness asserts against.
 */
export function analyzePostgresLog(text: string): AuditSummary {
  const entries = parsePostgresLog(text)

  const statements: AssessedStatement[] = []
  for (const line of entries) {
    if (line.kind !== 'statement') continue
    const sql = statementOf(line)
    if (!sql) continue
    statements.push({ line, assessment: classifyStatement(sql) })
  }

  const authenticationFailures = entries.filter((e) => e.kind === 'authentication_failure')
  const deniedAccess = entries.filter((e) => e.kind === 'denied')

  return {
    entries,
    statements,
    authenticationFailures,
    deniedAccess,
    suspicious: statements.filter((s) => isSuspicious(s.assessment)),
    users: distinct(entries.map((e) => e.user)),
    clients: distinct(entries.map((e) => e.client)),
  }
}

function distinct(values: (string | null)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (!value || value === '[unknown]' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}
