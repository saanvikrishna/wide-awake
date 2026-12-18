import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@core': path.resolve(__dirname, 'src/core'),
    },
  },
  test: {
    include: ['tests/stress/**/*.test.ts'],
    environment: 'node',
    pool: 'threads',
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
