import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,tsx}', 'src/main/**/*.test.ts'],
    // The tracker tests run on a fake clock and are deterministic. Under a parallel
    // `pnpm -r test` they are only starved of CPU (5 s alone, about 25 s in parallel), so the
    // 5 s default timed out without any race.
    testTimeout: 20_000,
  },
})
