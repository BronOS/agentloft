import { expect, test } from '@playwright/test'
import { running } from './fixture.ts'

type Bridge = Record<string, (...a: unknown[]) => Promise<unknown>>

test("only the window's own page is answered", async () => {
  const r = await running()
  try {
    const seen = await r.page.evaluate(() => ({
      verbs: Object.keys((window as { agentloft?: object }).agentloft ?? {}).toSorted(),
      firstRun: typeof (window as { agentloftFirstRun?: unknown }).agentloftFirstRun,
      node: typeof (window as { require?: unknown }).require,
    }))
    expect(seen).toEqual({
      verbs: ['confirmWiden', 'loginItem', 'onCommand', 'onWindows', 'openProject', 'platform', 'quit', 'setLoginItem', 'ticket', 'windows'],
      firstRun: 'undefined',
      node: 'undefined',
    })
    expect(typeof (await r.page.evaluate(() => (window as unknown as { agentloft: Bridge }).agentloft.ticket!()))).toBe('string')
    // Bad arguments are refused by main before any handler runs.
    const bad = await r.page.evaluate(async () => {
      const b = (window as unknown as { agentloft: Bridge }).agentloft
      const tries: [string, unknown[]][] = [
        ['confirmWiden', [{ kind: 'invite', project: '../x' }]],
        ['confirmWiden', [{ kind: 'pair', also: 'invite' }]],
        ['confirmWiden', [{ kind: 'openSignIn' }]],
        ['openProject', [5]],
        ['setLoginItem', ['yes']],
        ['ticket', ['extra']],
      ]
      const out: string[] = []
      for (const [verb, args] of tries) out.push(await b[verb]!(...args).then(() => `${verb}: answered`, () => `${verb}: refused`))
      return out
    })
    expect(bad.every((s) => s.endsWith('refused')), bad.join(', ')).toBe(true)
    // A frame inside the page gets no bridge.
    const inFrame = await r.page.evaluate(() => {
      const f = document.createElement('iframe')
      f.src = 'about:blank'
      document.body.append(f)
      const t = typeof (f.contentWindow as unknown as { agentloft?: unknown }).agentloft
      f.remove()
      return t
    })
    expect(inFrame).toBe('undefined')
  } finally {
    await r.done()
  }
})
