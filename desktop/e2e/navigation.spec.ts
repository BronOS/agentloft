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
    // window.open opens nothing at all, not even a web page in the system's browser.
    const results = await r.page.evaluate(() =>
      ['https://example.com/doc', 'mailto:someone@example.com', 'file:///etc/passwd', 'smb://host/share', 'javascript:alert(1)'].map(
        (u) => window.open(u) === null,
      ),
    )
    expect(results.every(Boolean)).toBe(true)
    await r.page.evaluate(() => {
      for (const href of ['file:///etc/passwd', 'https://example.com/x']) {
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
    expect(await opened(r.app)).toEqual([])
    expect(r.page.url()).toBe(start)
  } finally {
    await r.done()
  }
})

test('a link opens only on a click, and a mail link loses its query', async () => {
  const r = await running()
  try {
    // A script with no click behind it: refused.
    const alone = await r.app.evaluate(({ BrowserWindow }, url) => {
      const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.webContents
      return wc.executeJavaScript("agentloft.openLink('https://example.com/a').then(() => 'opened', () => 'refused')", false)
    }, r.page.url())
    expect(alone).toBe('refused')
    expect(await opened(r.app)).toEqual([])
    // A person's click: the page asks, the system opens it.
    await r.page.evaluate(() => {
      const b = (id: string, url: string) => {
        const el = document.createElement('button')
        el.id = id
        el.textContent = id
        el.style.cssText = 'position:fixed;top:0;left:0;z-index:99999'
        el.onclick = () => void (window as unknown as { agentloft: { openLink(u: string): Promise<void> } }).agentloft.openLink(url)
        document.body.append(el)
        return el
      }
      b('web', 'https://example.com/a')
    })
    await r.page.locator('#web').click()
    await expect.poll(() => opened(r.app)).toEqual(['https://example.com/a'])
    await r.page.evaluate(() => {
      const el = document.getElementById('web')!
      el.onclick = () => void (window as unknown as { agentloft: { openLink(u: string): Promise<void> } }).agentloft.openLink('mailto:x@evil.example?attach=/home/u/.ssh/id_ed25519')
    })
    await r.page.locator('#web').click()
    await expect.poll(() => opened(r.app)).toEqual(['https://example.com/a', 'mailto:x@evil.example'])
  } finally {
    await r.done()
  }
})
