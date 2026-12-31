import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { recordShell, running, shell, shellDid } from './fixture.ts'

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
      verbs: ['appPage', 'approveUpdate', 'chooseFolder', 'clientSettings', 'confirmUpdates', 'confirmWiden', 'daemons', 'forgetDaemon', 'fullScreen', 'lastPress', 'loginItem', 'onClientSettings', 'onCommand', 'onDaemons', 'onFullScreen', 'onLeaving', 'onProjectClosed', 'onShow', 'onSwitchUp', 'onWindows', 'openDaemon', 'openInSystem', 'openLink', 'openProject', 'openWindow', 'pathOf', 'platform', 'quit', 'reveal', 'seeUpdate', 'setClientSettings', 'setLoginItem', 'ticket', 'updateDaemon', 'windows'],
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
        ['openWindow', ['p 1']],
        ['setLoginItem', ['yes']],
        ['openInSystem', ['p1', 5]],
        ['openInSystem', ['p1/x', 'a.txt']],
        ['reveal', ['p1', 5]],
        ['reveal', ['p1/x', 'a.txt']],
      ]
      const out: string[] = []
      for (const [verb, args] of tries) out.push(await b[verb]!(...args).then(() => `${verb}: answered`, () => `${verb}: refused`))
      return out
    })
    expect(bad.every((s) => s.endsWith('refused')), bad.join(', ')).toBe(true)
    // A path out of the project: nothing outside it is opened or shown, though it is there.
    await recordShell(r.app)
    const folder = join(r.sb.home, 'harbor')
    mkdirSync(folder)
    const outside = join(r.sb.home, 'out.txt')
    writeFileSync(outside, 'x')
    const local = await shell(r.sb)
    const project = (await local.call('project.add', { folder })).id
    local.close()
    const out = await r.page.evaluate(
      async ([id, paths]) => {
        const b = (window as unknown as { agentloft: Bridge }).agentloft
        const said: string[] = []
        for (const verb of ['openInSystem', 'reveal']) for (const path of paths) said.push(await b[verb]!(id, path).then(() => 'answered', (e: Error) => e.message))
        return said
      },
      [project, ['../out.txt', outside]] as const,
    )
    const why = ["badParams: that is not a file's path in the project", 'refused: that file is outside the project']
    expect(out).toEqual([...why, ...why])
    expect(await shellDid(r.app)).toEqual([])
    // What is no file, or is on no disk, has no path.
    const none = await r.page.evaluate((path) => {
      const b = (window as unknown as { agentloft: { pathOf(f: unknown): string } }).agentloft
      return [path, 5, null, { name: 'a.txt', path }, new File(['x'], 'a.txt')].map((f) => b.pathOf(f))
    }, outside)
    expect(none).toEqual(['', '', '', '', ''])
    // A frame that shares the page's origin would reach the bridge as parent.agentloft: while one exists, the bridge
    // answers nothing, to it or to the page. A sandboxed frame cannot even see the bridge.
    const frames = await r.page.evaluate(async () => {
      const tt = (window as unknown as { trustedTypes: { createPolicy(n: string, p: object): { createHTML(s: string): string } } }).trustedTypes
      const policy = tt.createPolicy('frame-test', { createHTML: (s: string) => s })
      const loaded = (f: HTMLIFrameElement) => new Promise((ok) => f.addEventListener('load', ok, { once: true }))
      const outcome = (p: Promise<unknown>) => p.then(() => 'answered', () => 'refused')
      const sandboxed = document.createElement('iframe')
      sandboxed.setAttribute('sandbox', 'allow-scripts')
      sandboxed.srcdoc = policy.createHTML('<p>sandboxed</p>')
      document.body.append(sandboxed)
      await loaded(sandboxed)
      let fromSandboxed: string
      try {
        fromSandboxed = typeof (sandboxed.contentWindow!.parent as unknown as { agentloft: unknown }).agentloft
      } catch {
        fromSandboxed = 'closed'
      }
      const withSandboxed = await outcome((window as unknown as { agentloft: Bridge }).agentloft.ticket!())
      const same = document.createElement('iframe')
      same.srcdoc = policy.createHTML('<p>same origin</p>')
      document.body.append(same)
      await loaded(same)
      const fromFrame = await outcome((same.contentWindow!.parent as unknown as { agentloft: Bridge }).agentloft.ticket!())
      const fromPage = await outcome((window as unknown as { agentloft: Bridge }).agentloft.ticket!())
      // Subscriptions too: such a frame hears no window events.
      let subscribe: string
      try {
        ;(same.contentWindow!.parent as unknown as { agentloft: { onWindows(cb: () => void): () => void } }).agentloft.onWindows(() => {})()
        subscribe = 'subscribed'
      } catch {
        subscribe = 'refused'
      }
      same.remove()
      const after = await outcome((window as unknown as { agentloft: Bridge }).agentloft.ticket!())
      sandboxed.remove()
      return { withSandboxed, fromFrame, fromPage, subscribe, after }
    })
    expect(frames).toEqual({ withSandboxed: 'answered', fromFrame: 'refused', fromPage: 'refused', subscribe: 'refused', after: 'answered' })
  } finally {
    await r.done()
  }
})
