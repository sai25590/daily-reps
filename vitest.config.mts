import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Vitest 5 caches transformed files in node_modules/.vitest-cache by default. On this project (Windows,
    // Node 26) the cache now and then makes every test file fail with "Cannot read properties of undefined
    // (reading 'config')" after files change. Off: a little slower, always right.
    fsModuleCache: false,
  },
});
