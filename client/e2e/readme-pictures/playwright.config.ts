import { defineConfig, devices } from '@playwright/test'

// Takes the pictures of README.md again, into `docs/images/`; no suite runs it. It needs `cwebp` (Homebrew's `webp`). After
// `pnpm -C client build` and `cargo build -p agentloft-daemon -p aloft -p stand-in-agent`:
// `pnpm -C client exec playwright test -c e2e/readme-pictures`. Look at each before it is committed.
export default defineConfig({
  testDir: '.',
  testMatch: '*.shots.ts',
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  // GitHub shows them about 850 wide: a small window, so that its words can still be read there.
  use: { ...devices['Desktop Chrome'], viewport: { width: 1180, height: 720 }, deviceScaleFactor: 2, timezoneId: 'UTC', locale: 'en-GB' },
})
