import { defineConfig } from 'vitest/config'

/** Tests against a real Electric and Postgres (docker-compose.yml). */
export default defineConfig({
  test: {
    include: ['test/electric/**/*.test.ts'],
    // the files share one database and reset it at the start
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: { TZ: 'UTC' },
  },
})
