import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { environment: 'node', include: ['test/**/*.test.{ts,tsx}', 'src/main/**/*.test.ts'] }
})
