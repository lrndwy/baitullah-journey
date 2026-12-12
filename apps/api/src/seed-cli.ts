import './bootstrap-env'
import { createDatabase, getEnv, isModuleEnabled, runMigrations, type MigrationSource } from '@app/core'
import { moduleDescriptors } from './modules/index'
import { packagesManifest } from './modules/packages/packages.manifest'
import { readCatalogueState, seedDemoCatalogue } from './modules/packages/seed-demo'

/**
 * Loads the demo catalogue without starting the API.
 *
 *   node apps/api/dist/seed-cli.js            seed if the catalogue is empty
 *   node apps/api/dist/seed-cli.js --check    report what is there, change nothing
 *   node apps/api/dist/seed-cli.js --force    empty the demo tables first
 *
 * This exists because the boot hook refuses to run in production — correctly, a
 * deploy must never seed itself — which left a deployed stack with no supported
 * way to fill the catalogue. Running a command is explicit consent, so the gate
 * moves from "not production" to "someone asked for it".
 *
 * Migrations run first (skip with `--no-migrate`): the seed inserts into tables
 * that only exist after them, and "relation does not exist" is a worse error
 * than a slightly slower command.
 */

const args = new Set(process.argv.slice(2))
const force = args.has('--force')
const checkOnly = args.has('--check')
const migrate = !args.has('--no-migrate')

async function main(): Promise<void> {
  const env = getEnv()

  if (!isModuleEnabled(packagesManifest.name, packagesManifest.core)) {
    console.error(
      `The "${packagesManifest.name}" module is disabled (MODULES_DISABLED/MODULES_ENABLED); ` +
        'there is nowhere to seed a catalogue.',
    )
    process.exitCode = 1
    return
  }

  // `--force` truncates `inquiries` along with the catalogue, because an
  // inquiry must not survive the package it belongs to. On a live site those are
  // real customer messages, so the flag is refused outright rather than
  // documented as "be careful".
  if (force && env.NODE_ENV === 'production') {
    console.error(
      '--force is refused when NODE_ENV=production: it truncates inquiries.inquiries, ' +
        'which holds real customer messages. Seed without --force, or truncate deliberately in SQL.',
    )
    process.exitCode = 1
    return
  }

  const database = createDatabase()

  try {
    if (migrate) {
      const sources: MigrationSource[] = []
      for (const descriptor of moduleDescriptors) {
        if (!isModuleEnabled(descriptor.manifest.name, descriptor.manifest.core)) continue
        if (descriptor.migrationsDir) {
          sources.push({ name: descriptor.manifest.name, dir: descriptor.migrationsDir })
        }
      }
      const applied = await runMigrations(database.pool, sources)
      console.log(
        applied.length === 0 ? 'migrations: nothing to apply' : `migrations: applied ${applied.length}`,
      )
    }

    const before = await readCatalogueState(database.db)
    console.log(
      `catalogue: ${before.categories} categories, ${before.packages} packages ` +
        `(${before.withThumbnail} with a thumbnail)`,
    )

    if (checkOnly) {
      console.log('--check: nothing was written')
      return
    }

    const result = await seedDemoCatalogue(database.db, { force })

    if (result.action === 'skipped') {
      console.log(`skipped: ${result.reason}`)
      return
    }

    console.log(`${result.action}: ${result.reason}`)
    for (const [table, value] of Object.entries(result.counts)) {
      console.log(`  ${table.padEnd(14)} ${value}`)
    }
  } finally {
    await database.close()
  }
}

void main().catch((error: unknown) => {
  console.error('seed failed:', error)
  process.exit(1)
})
