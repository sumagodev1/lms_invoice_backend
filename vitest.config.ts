import { defineConfig } from 'vitest/config';

/*
 * Every test file gets its own PGlite database in memory (tests/helpers/app.ts): no database server, no credentials, nothing
 * real can be touched. The values below are test-only. Only `npm run test:pg` (mode postgres) uses a server: tests/helpers/postgres.ts.
 */
export default defineConfig(({ mode }) => ({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/setup/global.ts'],
    env: {
      NODE_ENV: 'test',
      TEST_DATABASE: mode === 'postgres' ? 'postgres' : '',
      LOG_LEVEL: 'silent',
      DB_DRIVER: 'pglite',
      SESSION_SECRET: 'test-only-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
      SECRETS_KEY: 'dGVzdC1vbmx5LXNlY3JldHMta2V5LTMyLWJ5dGVzISE=',
      BCRYPT_ROUNDS: '4',
      JOBS_ENABLED: 'false',
      STORAGE_DIR: 'storage/test',
      RATE_LIMIT_MAX: '100000',
      AUTH_RATE_LIMIT_MAX: '100000',
    },
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
}));
