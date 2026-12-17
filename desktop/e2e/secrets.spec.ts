import { expect, test } from '@playwright/test'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { running } from './fixture.ts'

function filesUnder(dir: string): string[] {
  let out: string[] = []
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) continue
    out = st.isDirectory() ? [...out, ...filesUnder(p)] : [...out, p]
  }
  return out
}

test('nothing is left behind', async () => {
  const r = await running()
  try {
    const ticket = await r.page.evaluate(() => (window as unknown as { agentloft: { ticket(): Promise<string> } }).agentloft.ticket())
    const local = readFileSync(join(r.sb.data, 'local-token'), 'utf8').trim()
    const secrets = [ticket, local]
    const stores = await r.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.cookie]))
    const proc = await r.app.evaluate(() => JSON.stringify([process.argv, process.env]))
    // A throwaway run's profile: beside its data.
    const files = filesUnder(join(r.sb.data, 'desktop')).filter((f) => !/\.(ldb|log)$|Cache|GPUCache|Code Cache/.test(f) || /Local Storage/.test(f))
    for (const s of secrets) {
      expect(stores.includes(s), 'the page’s storage and address').toBe(false)
      expect(proc.includes(s), 'main’s argv and environment').toBe(false)
      expect(r.d.log().includes(s), 'the daemon’s stderr').toBe(false)
      for (const f of files) expect(readFileSync(f).includes(s), f).toBe(false)
    }
    expect(r.page.url()).not.toContain('#')
  } finally {
    await r.done()
  }
})
