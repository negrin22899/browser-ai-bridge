import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30000,
    // Live services require an account and may forbid browser automation.
    // Keep normal integration runs deterministic and independent of user profiles.
    include: process.env.BAB_LIVE_PROVIDERS === '1'
      ? ['**/*.test.ts']
      : ['openai-api.test.ts', 'team-mode.test.ts'],
  },
});
