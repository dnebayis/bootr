import { defineConfig, devices } from '@playwright/test';
import { E2E_ENV } from './playwright.config';

/**
 * The e2e run of coins without an agent (`e2e-plain/`): the same mock-mode production build as `playwright.config.ts`,
 * with the one switch set (`NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS`, inlined at build time, so it needs a build of its own).
 * Run it by itself, after or before the main suite, never at the same time: both build into `.next`.
 *
 *   pnpm --filter web exec playwright test -c playwright.plain.config.ts
 *
 * The main suite runs with the switch unset and holds the other half: nothing of these coins shows there
 * (`e2e/plain-coins-off.spec.ts`).
 */
const PORT = Number(process.env.E2E_PLAIN_PORT ?? 3211);

/** Any non-zero address: mock mode never calls it. */
const PLAIN_ENV = { ...E2E_ENV, NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS: '0x00000000000000000000000000000000c01a0000' };

for (const [k, v] of Object.entries(PLAIN_ENV)) process.env[k] = v;

export default defineConfig({
  testDir: './e2e-plain',
  timeout: 45_000,
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    contextOptions: { reducedMotion: 'reduce' },
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm exec next build && pnpm exec next start -p ${PORT}`,
    url: `http://localhost:${PORT}/robots.txt`,
    timeout: 240_000,
    reuseExistingServer: false,
    env: { ...PLAIN_ENV },
  },
});
