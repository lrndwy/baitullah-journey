import { Controller, Get, Inject } from '@nestjs/common'
import { describeSslMode, type DatabaseHandle, type RedisClient } from '@app/core'
import { Public } from '../security/decorators'
import { APP_ENV, DATABASE, REDIS } from '../tokens'
import type { Env } from '@app/core'

/**
 * Liveness and readiness for orchestrators. `/health` must stay dependency-free
 * so a failing database never causes the platform to kill an otherwise
 * functioning container; `/ready` is where dependencies are actually probed.
 */
@Controller()
export class HealthController {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(APP_ENV) private readonly env: Env,
  ) {}

  @Public()
  @Get('health')
  health(): { status: string; uptimeSeconds: number } {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) }
  }

  /**
   * `/ready` reports whether the database is reachable *and* whether that
   * connection is actually encrypted. The second half comes from `pg_stat_ssl`
   * on the live backend, not from the configuration: a deployment that intends
   * TLS but whose pool silently fell back is exactly the failure this catches.
   *
   * This is the runtime counterpart of the lab's `STATUS;` / "SSL: Cipher in
   * use" check — a passive monitoring signal, not a one-off inspection.
   */
  @Public()
  @Get('ready')
  async ready(): Promise<{
    status: string
    checks: { database: boolean; redis: boolean }
    databaseTls: {
      configuredMode: string
      guarantee: string
      ssl: boolean | null
      protocol: string | null
      cipher: string | null
      bits: number | null
    }
  }> {
    const [database, tls, redis] = await Promise.all([
      this.database.pool
        .query('select 1')
        .then(() => true)
        .catch(() => false),
      this.databaseTls(),
      this.redis
        .ping()
        .then((reply) => reply === 'PONG')
        .catch(() => false),
    ])

    return {
      status: database && redis ? 'ready' : 'degraded',
      checks: { database, redis },
      databaseTls: {
        configuredMode: this.env.DATABASE_SSL_MODE,
        guarantee: describeSslMode(this.env.DATABASE_SSL_MODE),
        ...tls,
      },
    }
  }

  /**
   * Asks the server about the TLS state of *this* pool's connection. Uses the
   * same pool the application queries with, so the answer describes the real
   * session rather than a probe that could differ.
   */
  private async databaseTls(): Promise<{
    ssl: boolean | null
    protocol: string | null
    cipher: string | null
    bits: number | null
  }> {
    try {
      const { rows } = await this.database.pool.query<{
        ssl: boolean
        version: string | null
        cipher: string | null
        bits: number | null
      }>(
        `select s.ssl, s.version, s.cipher, s.bits
           from pg_stat_ssl s
           join pg_stat_activity a using (pid)
          where a.pid = pg_backend_pid()
          limit 1`,
      )
      const row = rows[0]
      return {
        ssl: row?.ssl ?? null,
        protocol: row?.version ?? null,
        cipher: row?.cipher ?? null,
        bits: row?.bits ?? null,
      }
    } catch {
      // An old server without pg_stat_ssl, or a connection that dropped between
      // the readiness probe and this query. Report nothing rather than failing
      // readiness for a diagnostic.
      return { ssl: null, protocol: null, cipher: null, bits: null }
    }
  }
}