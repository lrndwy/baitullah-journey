import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool, type PoolConfig } from 'pg'
import { getEnv, resolveEnvPath } from '../config/index'
import { schema } from './schema'
import { describeDatabaseTls, loadDatabaseSsl, type DatabaseTlsSummary } from './tls'

export type Database = NodePgDatabase<typeof schema>

export interface DatabaseHandle {
  db: Database
  pool: Pool
  close(): Promise<void>
}

/**
 * Builds the `pg` pool configuration from the environment. Exported so a test
 * can assert the TLS decision without opening a socket.
 *
 * `ssl` is passed as an object rather than a boolean: the boolean form asks
 * node to encrypt but not to verify, which is exactly the downgrade this
 * practicum exists to demonstrate is unsafe.
 */
export function databasePoolConfig(
  env: Pick<
    ReturnType<typeof getEnv>,
    | 'DATABASE_URL'
    | 'DATABASE_POOL_MAX'
    | 'DATABASE_SSL_MODE'
    | 'DATABASE_SSL_CA_FILE'
    | 'DATABASE_SSL_CERT_FILE'
    | 'DATABASE_SSL_KEY_FILE'
  >,
): PoolConfig {
  return {
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    ssl: loadDatabaseSsl({
      mode: env.DATABASE_SSL_MODE,
      // PEM paths are documented relative to the repository root, so resolve
      // them there rather than against whatever cwd this process happens to
      // have (`pnpm dev` runs the API from `apps/api`).
      caFile: env.DATABASE_SSL_CA_FILE ? resolveEnvPath(env.DATABASE_SSL_CA_FILE) : undefined,
      certFile: env.DATABASE_SSL_CERT_FILE ? resolveEnvPath(env.DATABASE_SSL_CERT_FILE) : undefined,
      keyFile: env.DATABASE_SSL_KEY_FILE ? resolveEnvPath(env.DATABASE_SSL_KEY_FILE) : undefined,
    }),
  }
}

/**
 * The TLS summary for the environment this process was given, with PEM paths
 * resolved the same way the pool resolves them. Exported so the boot log and
 * `/ready` describe the policy identically.
 */
export function databaseTlsSummary(
  env: Pick<ReturnType<typeof getEnv>, 'DATABASE_SSL_MODE' | 'DATABASE_SSL_CA_FILE'>,
): DatabaseTlsSummary {
  return describeDatabaseTls({
    mode: env.DATABASE_SSL_MODE,
    caFile: env.DATABASE_SSL_CA_FILE ? resolveEnvPath(env.DATABASE_SSL_CA_FILE) : undefined,
  })
}

/**
 * One pool per process. Modules receive the handle through dependency
 * injection and never construct their own connections, which is what keeps the
 * connection count predictable when the API is scaled horizontally.
 */
export function createDatabase(
  connectionString?: string,
  max?: number,
): DatabaseHandle {
  const env = getEnv()
  const config = databasePoolConfig(env)
  if (connectionString) config.connectionString = connectionString
  if (max !== undefined) config.max = max

  const pool = new Pool(config)
  const db = drizzle(pool, { schema })

  return {
    db,
    pool,
    close: async () => {
      await pool.end()
    },
  }
}