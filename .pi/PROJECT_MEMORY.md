# Project Memory

Persistent, curated notes for this repository. Keep entries factual and concise. Do not store secrets, credentials, or temporary command output.

## Architecture

## Conventions

## Decisions

## Known Issues

## Useful Commands

- 2026-11-22: #gotcha #build: `@app/core` and `@app/contracts` are consumed from their built `dist/` (package.json `types`/`exports` point at dist). After editing their `src`, run `pnpm --filter @app/core build` and `pnpm --filter @app/contracts build` before typechecking/linting `apps/api` or `apps/web`, or they see stale types (TS2305/TS2339). pi-lens's tsgo LSP daemons (`typescript-darwin-arm64/.../tsc --lsp`) hold an in-memory project snapshot and can keep reporting those errors after the rebuild; killing those `tsc --lsp` processes forces a fresh analysis (the CLI `pnpm lint` was already green).
