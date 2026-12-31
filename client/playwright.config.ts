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
    // Chrome as people have it, headless: there a plugin's frame runs in a process of its own, so this window sees no pointer over
    // it. The headless shell above keeps it in the window's process, and cannot show what breaks by that. It runs
    // what rests on a click or on the keys in a plugin's page (ADRs 0032, 0063, 0067), and notes on one.
    { name: 'isolated', use: { ...devices['Desktop Chrome'], channel: 'chromium' }, testMatch: ['frame-press.spec.ts', 'files-beside.spec.ts', 'qa-plugins-verify.spec.ts', 'view-notes.spec.ts', 'overlay-again.spec.ts', 'goals/{13,14,16,17,18,20}-*.spec.ts'] },
    // WebKit runs the CSP check, presses in a plugin's page, the layout check, the tab row (its menus open differently there) and its place in the centre's card, the panels over the
    // centre (sizes, focus and layers), a terminal's size, open files (their bytes, focus and overlay, what is typed in them, what a tree does with them, what lies beside them, and the ones a plugin keeps), the bundled editor, the SDK's editor, notes on a plugin's page, an overlay clicked for again, and the goals (T6: each goal in both browsers); the rest is the same code.
    // No pictures in its trace on a Mac: filming the window leaves surfaces behind in WindowServer, about ten a second,
    // until it aborts at some 39,000 and the login session ends (2026-12-27). The page's snapshots stay.
    { name: 'webkit', use: { ...devices['Desktop Safari'], trace: { mode: 'retain-on-failure', screenshots: process.platform !== 'darwin' } }, testMatch: ['csp.spec.ts', 'frame-press.spec.ts', 'layout.spec.ts', 'tab-row.spec.ts', 'back.spec.ts', 'tabs-centre.spec.ts', 'panels-room.spec.ts', 'plugin-panels.spec.ts', 'size.spec.ts', 'files.spec.ts', 'files-commands.spec.ts', 'files-typing.spec.ts', 'files-api.spec.ts', 'files-tree.spec.ts', 'files-paths.spec.ts', 'files-download.spec.ts', 'files-upload.spec.ts', 'files-drop.spec.ts', 'files-editor.spec.ts', 'files-own.spec.ts', 'files-beside.spec.ts', 'editor.spec.ts', 'view-notes.spec.ts', 'overlay-again.spec.ts', 'shown-tab.spec.ts', 'plugin-pictures.spec.ts', 'plugin-server.spec.ts', 'plugin-discover.spec.ts', 'plugin-updates.spec.ts', 'goals/*.spec.ts'] },
  ],
})
