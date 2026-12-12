import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common'
import { createLogger, getEnv, type DatabaseHandle } from '@app/core'
import { DATABASE } from '../../platform/tokens'
import { seedDemoCatalogue } from './seed-demo'

const logger = createLogger('seed-demo')

/**
 * Seeds the demo catalogue on boot, but only outside production: a deployment
 * must never inherit demo content by accident.
 *
 * In production the catalogue is filled by `seed-cli.ts`
 * (`node apps/api/dist/seed-cli.js`), which is an explicit operator action. Both
 * paths share `seedDemoCatalogue`, so they cannot drift.
 */
@Injectable()
export class SeedDemoService implements OnApplicationBootstrap {
  constructor(@Inject(DATABASE) private readonly database: DatabaseHandle) {}

  async onApplicationBootstrap(): Promise<void> {
    if (getEnv().NODE_ENV === 'production') return

    const result = await seedDemoCatalogue(this.database.db, {
      force: process.env.SEED_DEMO_FORCE === '1',
    })

    if (result.action === 'skipped') {
      logger.info({ reason: result.reason }, 'demo seed skipped')
      return
    }

    logger.info({ action: result.action, counts: result.counts }, 'demo catalogue seeded')
  }
}
