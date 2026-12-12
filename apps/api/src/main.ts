import 'reflect-metadata'
import './bootstrap-env'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import compression from 'compression'
import cookieParser from 'cookie-parser'
import helmet from 'helmet'
import {
  CORE_MIGRATIONS_DIR,
  corsOrigins,
  createLogger,
  databaseTlsSummary,
  getEnv,
  isModuleEnabled,
  runMigrations,
  trustProxySetting,
  type DatabaseHandle,
  type MigrationSource,
} from '@app/core'
import { AppModule } from './app.module'
import { requestContext } from './platform/http/request-context.middleware'
import { moduleDescriptors } from './modules/index'
import { DATABASE } from './platform/tokens'

async function bootstrap(): Promise<void> {
  const env = getEnv()
  const logger = createLogger('bootstrap')

  // Stated before anything can fail against the database: if the connection is
  // rejected, the log already says which CA this process trusts and how strong
  // the guarantee is, which is the pair of facts a TLS failure needs.
  logger.info({ databaseTls: databaseTlsSummary(env) }, 'database TLS policy')

  // Typed as Express, not the generic `INestApplication`: setting the proxy
  // policy is an Express concern and the generic interface does not expose it.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: env.LOG_LEVEL === 'silent' ? false : ['error', 'warn', 'log'],
  })

  app.use(requestContext)
  // Announced before the first request can depend on it. Behind the web app's
  // `/api` proxy the socket address is the proxy, so without this the rate
  // limiter and the audit trail would both see one client for the whole site.
  const trustProxy = trustProxySetting()
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy)
    logger.info({ trustProxy }, 'proxy hops trusted for the client address')
  }
  app.use(helmet())
  app.use(compression())
  app.use(cookieParser())
  app.enableCors({ origin: corsOrigins(), credentials: true })
  app.enableShutdownHooks()
  app.setGlobalPrefix('api', { exclude: ['health', 'ready'] })

  // Every module brings its own migrations; core owns the kernel schema.
  const sources: MigrationSource[] = [{ name: 'core', dir: CORE_MIGRATIONS_DIR }]
  for (const descriptor of moduleDescriptors) {
    if (!isModuleEnabled(descriptor.manifest.name, descriptor.manifest.core)) continue
    if (descriptor.migrationsDir) {
      sources.push({ name: descriptor.manifest.name, dir: descriptor.migrationsDir })
    }
  }
  const database = app.get<DatabaseHandle>(DATABASE)
  const applied = await runMigrations(database.pool, sources)
  logger.info({ applied: applied.length }, 'migrations up to date')

  await app.listen(env.PORT)

  const enabled = moduleDescriptors
    .filter((d) => isModuleEnabled(d.manifest.name, d.manifest.core))
    .map((d) => d.manifest.name)
  logger.info({ port: env.PORT, environment: env.NODE_ENV, modules: enabled }, 'api listening')
}

void bootstrap().catch((error: unknown) => {
  // Config and migration failures happen before the logger is configured, so
  // this is intentionally console: the process is about to die.
  console.error('API failed to start:', error)

  // The one TLS failure whose code does not say what to do about it. It means
  // the pinned CA is not the CA that signed the certificate the server is
  // presenting — usually because a redeploy regenerated the CA while postgres,
  // which only reads its certificate at start, kept serving the old one.
  if ((error as { code?: string } | undefined)?.code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    console.error(
      'hint: DATABASE_SSL_CA_FILE is not the CA that signed the server certificate. ' +
        'If the certificates were regenerated on a redeploy, postgres is still serving the ' +
        'previous one; recreate it so it reloads: ' +
        'docker compose -f docker/docker-compose.prod.yml up -d --force-recreate cert-init postgres',
    )
  }

  process.exit(1)
})
