import { defineConfig } from 'vitest/config'

// The statistics count by the local calendar: one zone for every machine that runs the tests.
process.env.TZ = 'UTC'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
})
