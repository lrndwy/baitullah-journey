import { BadRequestError } from '@app/core'
import type { ModuleManifest } from '@app/core'

export const backupManifest: ModuleManifest = {
  name: 'backup',
  title: 'Backups',
  description: 'Export and import database rows and stored files, in replace or merge mode.',
  version: '1.0.0',
  permissions: [
    { key: 'backup.read', description: 'List and download backups' },
    { key: 'backup.create', description: 'Create a backup' },
    { key: 'backup.restore', description: 'Restore from a backup' },
    { key: 'backup.delete', description: 'Delete a backup' },
  ],
  adminNav: [
    { label: 'Backup', path: '/admin/backups', icon: 'archive', permission: 'backup.read' },
  ],
  emits: ['backup.created', 'backup.restored'],
  /** Its own catalogue is intentionally excluded — see `backup.schema.ts`. */
  tables: [],
}

/** Where object bytes live, and where archives are stored. */
export const FILES_PREFIX = 'files/'
export const BACKUPS_PREFIX = 'backups/'

export const BACKUP_FORMAT_VERSION = 1

/**
 * Kernel-owned tables that hold live credentials and are therefore never
 * archived. They are reset by a `replace` restore so the restored database
 * cannot contain sessions issued against the pre-restore state.
 */
export const VOLATILE_TABLES: { schema: string; name: string }[] = [
  { schema: 'auth', name: 'sessions' },
  { schema: 'auth', name: 'password_reset_codes' },
]

export interface BackupManifestFile {
  formatVersion: number
  createdAt: string
  appModules: string[]
  tables: {
    /** `schema.table` — the identifier used in SQL. */
    id: string
    module: string
    columns: string[]
    primaryKey: string[]
    dataFile: string
    rows: number
  }[]
  objects: { key: string; size: number }[]
}

/**
 * `data/<table>.ndjson`, the only shape `create()` writes. Anything else in a
 * manifest is an attempt to point the reader somewhere else on disk.
 */
const DATA_FILE_PATTERN = /^data\/[A-Za-z0-9_.-]+\.ndjson$/

/**
 * Checks a manifest against what this deployment actually has, before a single
 * row is written.
 *
 * The manifest is authored by whoever produced the archive, so without this a
 * crafted one chooses its own target: `entry.id` becomes the table name and
 * `entry.columns` the column list, which is enough to insert an administrator
 * into `auth.users` and grant it a role. Quoting identifiers stops that from
 * being *injection*; it does not stop the target from being chosen. Comparing
 * against the registry's own table list is what makes an archive describe data
 * rather than instructions.
 *
 * Pure and exported so the rule is a value a test asserts, not a side effect
 * discovered in production.
 */
export function validateManifest(
  manifest: BackupManifestFile,
  declared: { id: string; columns: string[] }[],
): void {
  if (!Array.isArray(manifest.tables) || !Array.isArray(manifest.objects)) {
    throw new BadRequestError('That archive has a malformed manifest')
  }

  const known = new Map(declared.map((table) => [table.id, table]))
  const seen = new Set<string>()

  for (const entry of manifest.tables) {
    const target = known.get(entry.id)

    if (!target) {
      throw new BadRequestError(
        `That archive refers to a table this deployment does not have: ${entry.id}`,
      )
    }

    if (seen.has(entry.id)) {
      throw new BadRequestError(`That archive lists ${entry.id} more than once`)
    }
    seen.add(entry.id)

    if (!Array.isArray(entry.columns)) {
      throw new BadRequestError(`That archive has no column list for ${entry.id}`)
    }

    const unknown = entry.columns.filter((column) => !target.columns.includes(column))
    if (unknown.length > 0) {
      throw new BadRequestError(
        `That archive writes unknown columns to ${entry.id}: ${unknown.join(', ')}`,
      )
    }

    if (!DATA_FILE_PATTERN.test(entry.dataFile)) {
      throw new BadRequestError(`That archive has an invalid data file: ${entry.dataFile}`)
    }
  }

  for (const object of manifest.objects) {
    if (typeof object.key !== 'string' || !object.key.startsWith(FILES_PREFIX)) {
      throw new BadRequestError(`That archive stores an object outside ${FILES_PREFIX}: ${object.key}`)
    }
  }
}