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
      verbs: ['appPage', 'chooseFolder', 'clientSettings', 'confirmWiden', 'daemons', 'forgetDaemon', 'fullScreen', 'lastPress', 'loginItem', 'onClientSettings', 'onCommand', 'onDaemons', 'onFullScreen', 'onLeaving', 'onProjectClosed', 'onShow', 'onSwitchUp', 'onWindows', 'openDaemon', 'openLink', 'openProject', 'openWindow', 'platform', 'quit', 'setClientSettings', 'setLoginItem', 'ticket', 'windows'],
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
      ]
      const out: string[] = []
      for (const [verb, args] of tries) out.push(await b[verb]!(...args).then(() => `${verb}: answered`, () => `${verb}: refused`))
      return out
    })
    expect(bad.every((s) => s.endsWith('refused')), bad.join(', ')).toBe(true)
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
