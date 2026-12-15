import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Tests never read the real .env: each test builds its own config.
    env: { TZ: 'Asia/Kolkata' },
  },
})
