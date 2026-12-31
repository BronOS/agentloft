import { expect, test } from '@playwright/test'
import type { AccessInviteParams } from '@agentloft/sdk/protocol.gen.ts'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { answerDialogs, asked, asPage, daemon, exited, freePort, launch, sandbox, shell, stubExternal, windowAt } from './fixture.ts'

async function withProjects() {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  const s = await shell(sb)
  const a = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'a-')) })
  const b = await s.call('project.add', { folder: mkdtempSync(join(sb.dir, 'b-')) })
  const tab = async (project: string, title: string) =>
    (await s.call('terminal.open', { project, launch: { kind: 'command', argv: ['/bin/cat'] }, title, cols: 80, rows: 24 })).terminal
  const t1 = await tab(a.id, 'server')
  const t2 = await tab(a.id, 'tests')
  const tb = await tab(b.id, 'other')
  s.close()
  const app = await launch(sb)
  await stubExternal(app)
  const page = await windowAt(app, `http://localhost:${port}/`)
  const done = async () => {
    await app.close().catch(() => {})
    d.stdin?.end()
    await exited(d)
    sb.done()
  }
  return { sb, port, app, page, a, b, t1, t2, tb, done }
}

const widen = (page: import('@playwright/test').Page, what: unknown) =>
  page.evaluate((w) => (window as unknown as { agentloft: { confirmWiden(w: unknown): Promise<string | null> } }).agentloft.confirmWiden(w), what)

test('the dialog must be allowed', async () => {
  const r = await withProjects()
  try {
    for (const answer of ['no', 'throw'] as const) {
      await answerDialogs(r.app, answer)
      expect(await widen(r.page, { kind: 'invite', project: r.a.id, scope: 'all', tabs: [], expires: 'hour' }), answer).toBeNull()
    }
    const [q] = await asked(r.app)
    expect(q!.buttons[q!.defaultId], 'the default').toBe('Don’t Allow')
    expect(q!.cancelId).toBe(q!.defaultId)
    expect(q!.message).toContain(r.a.name)
    // Without an approval, a window cannot invite.
    const c = await asPage(r.page, r.port)
    const base: AccessInviteParams = { project: r.a.id, name: 'Guest', scope: 'all', tabs: [], expires: 'hour' }
    await expect(c.call('access.invite', base)).rejects.toThrow()
    await answerDialogs(r.app, 'yes')
    const approval = await widen(r.page, { kind: 'invite', project: r.a.id, scope: 'all', tabs: [], expires: 'hour' })
    expect(typeof approval).toBe('string')
    const made = await c.call('access.invite', { ...base, approval: approval! })
    expect(made.link).toContain('/join#')
    c.close()
  } finally {
    await r.done()
  }
})

test('an approval is for its project', async () => {
  const r = await withProjects()
  try {
    await answerDialogs(r.app, 'yes')
    const approval = await widen(r.page, { kind: 'invite', project: r.a.id, scope: 'all', tabs: [], expires: 'hour' })
    const c = await asPage(r.page, r.port)
    await expect(
      c.call('access.invite', { project: r.b.id, name: 'Guest', scope: 'all', tabs: [], expires: 'hour', approval: approval! } satisfies AccessInviteParams),
    ).rejects.toThrow()
    // An unknown project is not asked about at all: the call fails, in main's own words (null is only a person's no).
    const before = (await asked(r.app)).length
    await expect(widen(r.page, { kind: 'invite', project: 'nope', scope: 'all', tabs: [], expires: 'hour' })).rejects.toThrow(
      /agentloft could not read the project$/,
    )
    expect((await asked(r.app)).length).toBe(before)
    c.close()
  } finally {
    await r.done()
  }
})

test('an approval is for its tabs and its expiry, and the dialog names them', async () => {
  const r = await withProjects()
  try {
    await answerDialogs(r.app, 'yes')
    const only = { kind: 'invite', project: r.a.id, scope: 'only', tabs: [r.t1], expires: 'hour' } as const
    const approval = (await widen(r.page, only))!
    const [q] = await asked(r.app)
    expect(q!.detail).toContain('1 tab of')
    expect(q!.detail).toContain('server')
    expect(q!.detail).toContain('within an hour')
    const c = await asPage(r.page, r.port)
    // Each try spends the approval it carries, so each gets a new one for exactly the same thing.
    const base = async () => ({ project: r.a.id, name: 'Guest', approval: (await widen(r.page, only))! })
    expect(typeof approval).toBe('string')
    for (const other of [
      { scope: 'all', tabs: [], expires: 'hour' },
      { scope: 'only', tabs: [r.t2], expires: 'hour' },
      { scope: 'only', tabs: [r.t1, r.t2], expires: 'hour' },
      { scope: 'only', tabs: [r.t1], expires: 'week' },
    ] as const) {
      await expect(c.call('access.invite', { ...(await base()), ...other, tabs: [...other.tabs] }), JSON.stringify(other)).rejects.toThrow()
    }
    const made = await c.call('access.invite', { ...(await base()), scope: 'only', tabs: [r.t1], expires: 'hour' })
    expect(made.link).toContain('/join#')
    // A tab of another project is not asked about.
    const before = (await asked(r.app)).length
    expect(await widen(r.page, { ...only, tabs: [r.tb] })).toBeNull()
    expect((await asked(r.app)).length).toBe(before)
    c.close()
  } finally {
    await r.done()
  }
})

test('one confirmation at a time per window: a second ask while one is open gets nothing', async () => {
  const r = await withProjects()
  try {
    // The dialog stays open until the test answers it.
    await r.app.evaluate(({ dialog }) => {
      const g = globalThis as { shown?: number; answer?: (n: number) => void }
      g.shown = 0
      dialog.showMessageBox = (async (...args: unknown[]) => {
        g.shown!++
        const o = args.at(-1) as { buttons: string[] }
        const n = await new Promise<number>((ok) => (g.answer = ok))
        return { response: n === 1 ? o.buttons.indexOf('Allow') : o.buttons.indexOf('Don’t Allow'), checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    })
    const what = { kind: 'invite', project: r.a.id, scope: 'all', tabs: [], expires: 'hour' }
    const first = widen(r.page, what)
    await expect.poll(() => r.app.evaluate(() => (globalThis as { shown?: number }).shown)).toBe(1)
    expect(await widen(r.page, what), 'asked again while the first is open').toBeNull()
    expect(await r.app.evaluate(() => (globalThis as { shown?: number }).shown)).toBe(1)
    await r.app.evaluate(() => (globalThis as { answer?: (n: number) => void }).answer!(1))
    expect(typeof (await first)).toBe('string')
  } finally {
    await r.done()
  }
})
