import { defineConfig } from '@playwright/test'

// The app under Playwright's Electron driver, one worker: each test starts its own app (and daemon) on throwaway data.
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
})
