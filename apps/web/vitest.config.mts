import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * The `@/*` alias lives in `tsconfig.json` for Next's compiler; vitest does not
 * read that, so it is declared here too. Without it any test of a module that
 * imports through `@/...` fails to resolve, which is most of the app.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
  },
})
