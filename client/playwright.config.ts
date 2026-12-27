import { defineConfig, devices } from '@playwright/test'

// Each spec file starts its own daemon (e2e/fixture.ts) on throwaway data. `pnpm e2e` builds the client, then the
// daemon that embeds it, then runs these.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // WebKit runs the CSP check, the layout check, the tab row (its menus open differently there), the panels over the
    // centre (sizes, focus and layers), open files (their bytes, focus and overlay, what is typed in them, and what a tree does with them), the bundled editor, the SDK's editor and the goals (T6: each goal in both browsers); the rest is the same code.
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: ['csp.spec.ts', 'layout.spec.ts', 'tab-row.spec.ts', 'panels-room.spec.ts', 'files.spec.ts', 'files-commands.spec.ts', 'files-typing.spec.ts', 'files-api.spec.ts', 'files-tree.spec.ts', 'files-paths.spec.ts', 'files-download.spec.ts', 'files-upload.spec.ts', 'files-editor.spec.ts', 'editor.spec.ts', 'goals/*.spec.ts'] },
  ],
})
