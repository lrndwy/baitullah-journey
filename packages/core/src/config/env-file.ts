import { existsSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { loadEnvFile } from 'node:process'

/** The `.env` this process actually loaded, if any. */
let loadedFile: string | undefined

/**
 * Loads the first `.env` found at or above `startDir`.
 *
 * In a container the environment is already populated by the orchestrator, so
 * nothing is found and nothing is loaded. Locally this replaces a `dotenv`
 * dependency with Node's built-in reader.
 */
export function loadEnvFileFromAncestors(startDir: string = process.cwd()): string | undefined {
  let dir = resolve(startDir)

  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = resolve(dir, '.env')
    if (existsSync(candidate)) {
      loadEnvFile(candidate)
      loadedFile = candidate
      return candidate
    }

    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  return undefined
}

/**
 * Directory of the loaded `.env`, or `undefined` when the environment was
 * inherited instead of read from a file (a container, or a test runner).
 */
export function envFileDir(): string | undefined {
  return loadedFile ? dirname(loadedFile) : undefined
}

/**
 * Resolves a path taken from an environment variable. Relative paths are read
 * from the repository root — the directory holding the `.env` — not from the
 * process working directory, which differs between `pnpm dev` (a workspace
 * package) and a one-off script. Absolute paths pass through unchanged, so a
 * container's `/certs/...` is untouched.
 */
export function resolveEnvPath(path: string): string {
  if (isAbsolute(path)) return path
  return resolve(envFileDir() ?? process.cwd(), path)
}