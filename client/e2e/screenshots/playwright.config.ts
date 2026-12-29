import { defineConfig, devices } from '@playwright/test'

// Makes the bundled plugins' screenshots again (ADR 0074), straight into their folders: no suite runs it. After
// `pnpm -C client build` and `cargo build -p agentloft-daemon -p aloft -p stand-in-agent`:
// `pnpm -C client exec playwright test -c e2e/screenshots`. Look at each before it is committed.
export default defineConfig({
  testDir: '.',
  testMatch: '*.shots.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  // 1600 by 1000 pixels, at a size where the words can still be read when the picture is shown at half of it.
  use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.25, colorScheme: 'light', timezoneId: 'UTC', locale: 'en-GB' },
})
