// The Browser in the app: a page is a `<webview>` in a session of its own, vetted by main; a file outside the project
// shows only after the system's dialog; a script in the window gets no other webview; a file's page does not leave by
// itself; a new window goes to the system's browser.

import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, test, type ElectronApplication } from '@playwright/test'
import type { PageInfo } from '@agentloft/sdk/protocol.gen.ts'
import { answerDialogs, asked, daemon, exited, freePort, launch, opened, sandbox, shell, stubExternal, windowAt } from './fixture.ts'

let site: Server
let url: string
let hits: string[] = []
test.beforeAll(async () => {
  site = createServer((q, r) => {
    hits.push(q.url ?? '')
    r.setHeader('X-Frame-Options', 'DENY')
    r.setHeader('Content-Type', 'text/html')
    r.end(`<title>Site</title><body>at ${q.url}</body>`)
  })
  await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok))
  url = `http://localhost:${(site.address() as AddressInfo).port}`
})
test.afterAll(() => void site.close())

/** Runs code in the only page there is, as its own script. */
const inGuest = (app: ElectronApplication, code: string): Promise<unknown> =>
  app.evaluate(({ webContents }, c) => {
    const g = webContents.getAllWebContents().filter((w) => w.getType() === 'webview')
    return g.length === 1 ? g[0]!.executeJavaScript(c) : `${g.length} pages`
  }, code)

async function ready() {
  hits = []
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  const local = await shell(sb)
  const folder = join(sb.home, 'harbor')
  mkdirSync(folder)
  mkdirSync(join(sb.home, 'elsewhere'))
  writeFileSync(join(folder, 'a.html'), '<title>Mock</title><body>a file</body>')
  writeFileSync(join(folder, 'leaves.html'), `<title>Leaves</title><body><script>location = '${url}/stolen'</script></body>`)
  writeFileSync(join(sb.home, 'elsewhere', 'out.html'), '<title>Out</title><body>from elsewhere</body>')
  const project = (await local.call('project.add', { folder })).id
  const app = await launch(sb)
  await stubExternal(app)
  const page = await windowAt(app, `http://localhost:${port}/`)
  await page.goto(`http://localhost:${port}/p/${project}`)
  const open = async (address: string) => (await local.call('browser.open', { project, address, cwd: folder, new: true })).page
  const state = async (id: number): Promise<PageInfo | undefined> => (await local.call('state.sync', {})).pages.find((p) => p.id === id)
  const done = async () => {
    local.close()
    await app.close().catch(() => {})
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
  return { sb, port, app, page, local, project, open, state, done }
}

test('a file and a site that forbids framing show, in a session without agentloft’s sign-in', async () => {
  const r = await ready()
  try {
    const a = await r.open('a.html')
    await expect.poll(() => inGuest(r.app, 'document.body.innerText')).toBe('a file')
    await expect.poll(async () => (await r.state(a.id))?.title).toBe('Mock')
    expect((await r.state(a.id))!.address, 'never the keyed address').toBe('a.html')
    expect(await inGuest(r.app, 'typeof window.agentloft + typeof window.require + typeof window.process')).toBe('undefined'.repeat(3))
    const prefs = await r.app.evaluate(({ webContents }) => {
      const g = webContents.getAllWebContents().find((w) => w.getType() === 'webview')!
      const p = (g as unknown as { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences()
      return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, node: p.nodeIntegration, own: g.session !== g.hostWebContents!.session }
    })
    expect(prefs).toEqual({ sandbox: true, contextIsolation: true, node: false, own: true })
    // agentloft itself is out of its reach.
    expect(await inGuest(r.app, `fetch('http://localhost:${r.port}/', { mode: 'no-cors' }).then(() => 'reached', () => 'refused')`)).toBe('refused')

    await r.local.call('browser.go', { page: a.id, address: `${url}/x` })
    await expect.poll(() => inGuest(r.app, 'document.body.innerText')).toBe('at /x')
    await expect.poll(async () => (await r.state(a.id))?.title).toBe('Site')
    await r.page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect.poll(() => inGuest(r.app, 'document.body.innerText')).toBe('a file')
    await expect.poll(async () => (await r.state(a.id))?.address).toBe('a.html')
  } finally {
    await r.done()
  }
})

test('a file’s page does not leave by itself; a new window goes to the system’s browser on a click', async () => {
  const r = await ready()
  try {
    const p = await r.open('leaves.html')
    await expect.poll(async () => (await r.state(p.id))?.title).toBe('Leaves')
    await r.page.waitForTimeout(300)
    expect(hits).toEqual([])
    expect(await inGuest(r.app, 'document.title')).toBe('Leaves')
    // No click: nothing opens.
    await inGuest(r.app, `void window.open('${url}/ad')`)
    expect(await opened(r.app)).toEqual([])
    await inGuest(r.app, `document.body.innerHTML = '<a target=_blank href="${url}/link" style="position:fixed;inset:0">x</a>'; 0`)
    const box = (await r.page.locator('.vframe[data-page] webview').boundingBox())!
    await r.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(() => opened(r.app)).toEqual([`${url}/link`])
    expect(hits).toEqual([])
  } finally {
    await r.done()
  }
})

test('a folder outside the project shows only after the system’s own dialog', async () => {
  const r = await ready()
  try {
    await answerDialogs(r.app, 'no')
    await r.open(join(r.sb.home, 'elsewhere', 'out.html'))
    const show = r.page.getByRole('button', { name: 'Show this folder' })
    await show.click()
    await expect.poll(async () => (await asked(r.app)).length).toBe(1)
    const [q] = await asked(r.app)
    expect(q!.message).toContain('elsewhere” in harbor?')
    await expect(show).toBeVisible()
    await answerDialogs(r.app, 'yes')
    await show.click()
    await expect.poll(() => inGuest(r.app, 'document.body.innerText')).toBe('from elsewhere')
  } finally {
    await r.done()
  }
})

test('a script in the window gets no other webview', async () => {
  const r = await ready()
  try {
    await r.open(`${url}/x`)
    await expect.poll(() => inGuest(r.app, 'document.body.innerText')).toBe('at /x')
    await r.page.evaluate((u) => {
      for (const [src, partition] of [['https://example.com/', 'persist:browser'], ['file:///etc/passwd', 'persist:browser'], [`${u}/x`, ''], [`${location.origin}/`, 'persist:browser']]) {
        const v = document.createElement('webview')
        if (partition) v.setAttribute('partition', partition)
        v.setAttribute('src', src!)
        document.body.append(v)
      }
    }, url)
    await r.page.waitForTimeout(500)
    expect(await r.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => w.getType() === 'webview').map((w) => w.getURL()))).toEqual([`${url}/x`])
  } finally {
    await r.done()
  }
})
