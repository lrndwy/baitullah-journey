import { describe, expect, it } from 'vitest'
import { validateManifest, type BackupManifestFile } from './backup.manifest'

/**
 * A backup archive is written by whoever produced it, so its manifest is
 * attacker-controlled input. These cases are the ones that turn a "restore"
 * into planting an administrator or reading a file off the host.
 */

const DECLARED = [
  { id: 'content.articles', columns: ['id', 'title', 'slug'] },
  { id: 'auth.users', columns: ['id', 'email', 'password_hash'] },
]

function manifest(over: Partial<BackupManifestFile> = {}): BackupManifestFile {
  return {
    formatVersion: 1,
    createdAt: '2026-12-13T00:00:00.000Z',
    appModules: ['content'],
    tables: [
      {
        id: 'content.articles',
        module: 'content',
        columns: ['id', 'title', 'slug'],
        primaryKey: ['id'],
        dataFile: 'data/content__articles.ndjson',
        rows: 1,
      },
    ],
    objects: [],
    ...over,
  }
}

describe('validateManifest', () => {
  it('accepts a manifest that describes the tables this deployment has', () => {
    expect(() => validateManifest(manifest(), DECLARED)).not.toThrow()
  })

  it('rejects a table the deployment does not declare', () => {
    const forged = manifest({
      tables: [
        {
          id: 'auth.sessions',
          module: 'auth',
          columns: ['id'],
          primaryKey: ['id'],
          dataFile: 'data/auth__sessions.ndjson',
          rows: 0,
        },
      ],
    })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/does not have: auth\.sessions/)
  })

  it('rejects a column the declared table does not have', () => {
    const forged = manifest({
      tables: [
        {
          id: 'auth.users',
          module: 'auth',
          columns: ['id', 'email', 'is_admin'],
          primaryKey: ['id'],
          dataFile: 'data/auth__users.ndjson',
          rows: 1,
        },
      ],
    })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/unknown columns to auth\.users: is_admin/)
  })

  it('rejects a data file that points outside the archive', () => {
    const forged = manifest({
      tables: [
        {
          id: 'content.articles',
          module: 'content',
          columns: ['id', 'title', 'slug'],
          primaryKey: ['id'],
          dataFile: '../../../../etc/passwd',
          rows: 1,
        },
      ],
    })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/invalid data file/)
  })

  it('rejects an absolute data file path', () => {
    const forged = manifest({
      tables: [
        {
          id: 'content.articles',
          module: 'content',
          columns: ['id'],
          primaryKey: ['id'],
          dataFile: '/etc/passwd',
          rows: 1,
        },
      ],
    })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/invalid data file/)
  })

  it('rejects an object key outside the files prefix', () => {
    const forged = manifest({ objects: [{ key: '../secrets/ca-key.pem', size: 1 }] })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/outside files\//)
  })

  it('rejects the same table listed twice', () => {
    const base = manifest().tables[0]!
    const forged = manifest({ tables: [base, base] })

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/more than once/)
  })

  it('rejects a malformed manifest instead of iterating whatever it got', () => {
    const forged = { ...manifest(), tables: 'nope' } as unknown as BackupManifestFile

    expect(() => validateManifest(forged, DECLARED)).toThrowError(/malformed/)
  })
})
