import { expect, test } from '@playwright/test'
import { opened, running } from './fixture.ts'

test('the window stays on the daemon', async () => {
  const r = await running()
  try {
    const start = r.page.url()
    const windows = r.app.windows().length
    // A page that tries to leave stays where it is.
    await r.page.evaluate(() => void (location.href = 'http://example.com/'))
    await r.page.evaluate(() => void (location.href = 'file:///etc/passwd'))
    await r.page.evaluate((port) => void (location.href = `http://localhost:${port}/open#not-in-the-app`), r.port)
    expect(await r.page.evaluate(() => location.href)).toBe(start)
    // New windows: none. Web and mail links go to the system's browser; nothing that runs or reaches files does.
    const results = await r.page.evaluate(() =>
      ['https://example.com/doc', 'mailto:someone@example.com', 'file:///etc/passwd', 'smb://host/share', 'javascript:alert(1)', 'vscode://x'].map(
        (u) => window.open(u) === null,
      ),
    )
    expect(results.every(Boolean)).toBe(true)
    await r.page.evaluate(() => {
      for (const href of ['file:///etc/passwd', 'smb://host/share']) {
        const a = document.createElement('a')
        a.href = href
        a.target = '_blank'
        document.body.append(a)
        a.click()
        a.remove()
      }
    })
    // Main has answered every request by the time a later call returns.
    await r.page.evaluate(() => (window as unknown as { agentloft: { windows(): Promise<unknown> } }).agentloft.windows())
    expect(r.app.windows()).toHaveLength(windows)
    expect(await opened(r.app)).toEqual(['https://example.com/doc', 'mailto:someone@example.com'])
    expect(r.page.url()).toBe(start)
  } finally {
    await r.done()
  }
})
