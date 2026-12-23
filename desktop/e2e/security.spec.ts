import { expect, test } from '@playwright/test'
import type { ElectronApplication } from '@playwright/test'
import { launch, running, sandbox, windowAt } from './fixture.ts'

async function prefs(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((w) => {
      // Not in Electron's types, but there: the preferences the page was made with.
      const p = (w.webContents as unknown as { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences()
      return {
        sandbox: p.sandbox,
        contextIsolation: p.contextIsolation,
        nodeIntegration: p.nodeIntegration,
        nodeIntegrationInSubFrames: p.nodeIntegrationInSubFrames,
        webviewTag: p.webviewTag,
        webSecurity: p.webSecurity,
      }
    }),
  )
}

const LOCKED = { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true }
/** A project window may ask for a webview; main vets each (`browser.spec.ts`). */
const PROJECT = { ...LOCKED, webviewTag: true }

test('each window is locked', async () => {
  const sb = sandbox()
  const first = await launch(sb)
  try {
    await windowAt(first, 'agentloft-app://first-run/')
    expect(await prefs(first)).toEqual([LOCKED])
  } finally {
    await first.close()
    sb.done()
  }
  const r = await running()
  try {
    expect(await prefs(r.app)).toEqual([PROJECT])
    // A permission the page asks for is refused, except the clipboard of its own origin.
    const notify = await r.page.evaluate(() => Notification.requestPermission())
    expect(notify).not.toBe('granted')
  } finally {
    await r.done()
  }
})
