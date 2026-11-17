import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // needs Docker: run with `npm run test:electric`
    exclude: ['test/electric/**'],
  },
})
