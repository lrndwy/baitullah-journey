import { describe, expect, it } from 'vitest'
import {
  analyzePostgresLog,
  classifyStatement,
  parsePostgresLog,
  statementOf,
} from './log-analysis'

describe('classifyStatement', () => {
  it('leaves an ordinary read alone', () => {
    expect(classifyStatement('SELECT * FROM audit_lab.transaksi;').severity).toBe('normal')
  })

  it('marks writes and privilege changes as sensitive', () => {
    expect(classifyStatement("INSERT INTO audit_lab.transaksi VALUES (1,'Andi',100000,'2026-01-01');").severity).toBe('sensitive')
    expect(classifyStatement("DELETE FROM audit_lab.transaksi WHERE id = 1;").severity).toBe('sensitive')
    expect(classifyStatement('GRANT SELECT ON audit_lab.transaksi TO user2;').severity).toBe('sensitive')
    expect(classifyStatement("CREATE ROLE attacker LOGIN PASSWORD 'x';").severity).toBe('sensitive')
    expect(classifyStatement('SELECT * FROM pg_authid;').severity).toBe('sensitive')
  })

  it('flags destructive DDL — the module’s own DROP example', () => {
    const drop = classifyStatement('DROP TABLE transaksi;')
    expect(drop.severity).toBe('suspicious')
    expect(drop.reasons.join(' ')).toMatch(/DROP/i)
    expect(classifyStatement('TRUNCATE audit_lab.transaksi;').severity).toBe('suspicious')
    expect(classifyStatement('ALTER SYSTEM SET log_statement = none;').severity).toBe('suspicious')
  })

  it('flags a write with no predicate to bound it', () => {
    expect(classifyStatement('DELETE FROM audit_lab.transaksi;').severity).toBe('suspicious')
    expect(classifyStatement('UPDATE audit_lab.transaksi SET jumlah = 0;').severity).toBe('suspicious')
  })

  it('flags the signatures of an injection attempt', () => {
    expect(classifyStatement("SELECT * FROM users WHERE email = '' OR 1=1 --';").severity).toBe('suspicious')
    expect(classifyStatement("SELECT * FROM users UNION SELECT NULL, rolpassword FROM pg_authid;").severity).toBe('suspicious')
    expect(classifyStatement('COPY t FROM PROGRAM \'curl evil\';').severity).toBe('suspicious')
  })
})

/** The exact prefix the lab configures: %m [%p] user=%u db=%d app=%a client=%h */
const LINE = (level: string, message: string, user = 'user1', client = '172.18.0.1') =>
  `2026-11-23 16:40:12.345 UTC [4210] user=${user} db=app app=psql client=${client} ${level}:  ${message}`

const SAMPLE = [
  LINE('LOG', 'connection received: host=172.18.0.1 port=50123'),
  LINE('LOG', 'connection authenticated: identity="user1" method=scram-sha-256'),
  LINE('LOG', 'statement: SELECT * FROM audit_lab.transaksi;'),
  // Application traffic goes through the extended protocol, which the server
  // logs as `execute`, with the bound values on a DETAIL line.
  LINE('LOG', 'execute <unnamed>: INSERT INTO audit_lab.transaksi (nama, jumlah, tanggal) VALUES ($1,$2,$3)'),
  LINE('DETAIL', "Parameters: $1 = 'Andi', $2 = '100000', $3 = '2026-01-01'"),
  LINE('LOG', 'statement: DROP TABLE audit_lab.transaksi;'),
  LINE('ERROR', 'must be owner of table transaksi'),
  LINE('FATAL', 'password authentication failed for user "user1"'),
  LINE('LOG', 'disconnection: session time: 0:00:00.123 user=user1 database=app host=172.18.0.1'),
].join('\n')

describe('parsePostgresLog', () => {
  it('reads the prefix into who / when / from where', () => {
    const entries = parsePostgresLog(SAMPLE)
    const first = entries[0]!
    expect(first.occurredAt).toBe('2026-11-23 16:40:12.345 UTC')
    expect(first.pid).toBe('4210')
    expect(first.user).toBe('user1')
    expect(first.database).toBe('app')
    expect(first.client).toBe('172.18.0.1')
    expect(first.level).toBe('LOG')
  })

  it('recognises connection, statement, denial and auth failure lines', () => {
    const kinds = parsePostgresLog(SAMPLE).map((e) => e.kind)
    expect(kinds).toContain('connection')
    expect(kinds).toContain('statement')
    expect(kinds).toContain('denied')
    expect(kinds).toContain('authentication_failure')
    expect(kinds).toContain('disconnection')
  })

  it('attaches a DETAIL line to the statement it belongs to', () => {
    const denied = parsePostgresLog(SAMPLE).find((e) => e.kind === 'statement' && /INSERT/.test(e.message))!
    expect(denied.message).toContain('Parameters: $1')
    // The values stay in the record, but the classifier reasons about the SQL.
    expect(statementOf(denied)).toBe(
      'INSERT INTO audit_lab.transaksi (nama, jumlah, tanggal) VALUES ($1,$2,$3)',
    )
  })

  it('folds a multi-line statement back together', () => {
    const multiline = [
      LINE('LOG', 'statement: SELECT name, setting FROM pg_settings WHERE name IN'),
      "      'log_statement',",
      "      'log_connections'",
      LINE('LOG', 'statement: SELECT 1;'),
    ].join('\n')
    const entries = parsePostgresLog(multiline)
    expect(entries).toHaveLength(2)
    expect(statementOf(entries[0]!)).toContain("'log_connections'")
  })

  it('extracts the SQL from a statement line', () => {
    const statement = parsePostgresLog(SAMPLE).find((e) => e.kind === 'statement')!
    expect(statementOf(statement)).toBe('SELECT * FROM audit_lab.transaksi;')
  })
})

describe('analyzePostgresLog', () => {
  const summary = analyzePostgresLog(SAMPLE)

  it('separates statements from connection chatter', () => {
    expect(summary.statements).toHaveLength(3)
  })

  it('counts the failed login and the refused access', () => {
    expect(summary.authenticationFailures).toHaveLength(1)
    expect(summary.deniedAccess).toHaveLength(1)
  })

  it('reads a parameterised write, not only simple statements', () => {
    expect(summary.statements.some((s) => /INSERT INTO audit_lab\.transaksi/.test(statementOf(s.line) ?? ''))).toBe(true)
  })

  it('surfaces the destruction attempt, and only that, as suspicious', () => {
    expect(summary.suspicious).toHaveLength(1)
    expect(statementOf(summary.suspicious[0]!.line)).toBe('DROP TABLE audit_lab.transaksi;')
  })

  it('reports the actors and the client addresses it saw', () => {
    expect(summary.users).toEqual(['user1'])
    expect(summary.clients).toEqual(['172.18.0.1'])
  })
})
