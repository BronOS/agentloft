// QA for the plugin screens, beyond the goals: they pass axe as the rest of the client does (both schemes); the
// uninstall dialog's "Also delete its data and sign-ins" really takes the plugin's secret with it (ADR 0030); a
// view hidden from a guest does not hide its tab group's name (ADR 0031).

import AxeBuilder from '@axe-core/playwright'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { Client } from '@agentloft/sdk/client.ts'
import type { Group, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { expect, test, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { freshProject, guestClient, open, showIn } from './goals/layout-helpers.ts'
import {
  copyPlugin,
  gitPlugin,
  HIDDEN,
  indexRepo,
  installTestPlugins,
  linkAndApprove,
  openView,
  pluginDaemon,
  probeOk,
  RUNTIME,
  showProject,
  signInTrusted,
  untilReady,
  viewFrame,
  wholeLayout,
} from './goals/plugin-helpers.ts'


let daemon: Daemon
let owner: Client
let harbor: ProjectId
let outside: string
test.beforeAll(async () => {
  outside = mkdtempSync('/tmp/al-e2e-repos-')
  const hidden = gitPlugin(outside, 'test.hidden', 'v1.0.0')
  const entry = { id: 'test.hidden', name: 'Test hidden', description: 'From the test index.', repo: hidden, tag: 'v1.0.0' }
  const index = indexRepo(outside, [
    { ...entry, version: '1.0.0', sdk: '^1.0' },
    { ...entry, id: 'test.future', name: 'Test future', version: '9.0.0', sdk: '^2.0' },
  ])
  daemon = await pluginDaemon({ indexUrl: index })
  owner = await daemon.trusted()
  harbor = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installTestPlugins(daemon, [harbor])
})
test.afterAll(async () => {
  await daemon?.stop()
  if (outside) rmSync(outside, { recursive: true, force: true })
})

/** axe as `a11y.spec.ts` runs it. A view's frame element is checked (its title); the page inside is the plugin's own. */
async function axe(page: Page) {
  // `options` first: it replaces the run's options, which `withTags` then adds to.
  const found = await new AxeBuilder({ page })
    .options({ iframes: false })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('.xterm-screen')
    .analyze()
  return found.violations
    .map((v) => ({ ...v, nodes: v.nodes.filter((n) => !rowButtons(v.id, n.target.join(' '))) }))
    .filter((v) => v.nodes.length)
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}
/** The one finding `a11y.spec.ts` lets through: the tab row's own buttons beside its tabs. */
function rowButtons(rule: string, target: string): boolean {
  return rule === 'aria-required-children' && /\[role="?tablist"?\]|\.tabrow/.test(target)
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} scheme`, () => {
    test.use({ colorScheme: scheme })

    test('Installed, a plugin page, its uninstall dialog, Discover and an install dialog', async ({ context, page }) => {
      await signInTrusted(context, page, daemon)
      await page.goto(`${daemon.url}/p/${harbor}`)
      await page.goto(`${daemon.url}/settings/plugins`)
      await expect(page.getByRole('heading', { level: 1, name: 'Plugins' })).toBeVisible()
      expect(await axe(page), 'installed').toEqual([])

      await page.goto(`${daemon.url}/settings/plugin/${RUNTIME}`)
      await expect(page.getByRole('heading', { level: 1, name: 'Test runtime' })).toBeVisible()
      expect(await axe(page), 'plugin page').toEqual([])
      await page.getByRole('button', { name: /^Uninstall/ }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      expect(await axe(page), 'uninstall dialog').toEqual([])
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()

      await page.goto(`${daemon.url}/settings/plugins/discover`)
      await expect(page.getByRole('button', { name: /Test hidden/ })).toBeVisible()
      expect(await axe(page), 'discover').toEqual([])
      await page.getByRole('button', { name: /Test hidden/ }).click()
      await page.getByRole('button', { name: 'Install' }).click()
      const approve = page.getByRole('dialog', { name: 'Install Test hidden?' })
      await expect(approve).toBeVisible()
      expect(await axe(page), 'install dialog').toEqual([])
      await approve.getByRole('button', { name: 'Cancel' }).click()
    })

    test('a window with a view in a tab and an overlay, and the palette with a plugin row', async ({ context, page }) => {
      await signInTrusted(context, page, daemon)
      const tab = await openView(owner, harbor, 'tab', `tab-${scheme}`)
      await showProject(page, daemon, harbor)
      await page.getByRole('tab', { name: /Probe panel/ }).click()
      await untilReady(page, tab)
      expect(await axe(page), 'tab').toEqual([])
      // Opened once the window is up: an overlay opened before it loads waits under the overlays' counter.
      const overlay = await openView(owner, harbor, 'overlay', `over-${scheme}`)
      await untilReady(page, overlay)
      expect(await axe(page), 'overlay').toEqual([])
      await page.keyboard.press('Escape')

      await page.getByRole('main').click({ position: { x: 5, y: 5 } })
      await page.keyboard.press('Control+Alt+Shift+KeyP')
      const palette = page.getByRole('dialog', { name: 'Command palette' })
      await expect(palette.getByRole('option', { name: /Test runtime › Open the probe panel/ })).toBeVisible()
      expect(await axe(page), 'palette').toEqual([])
      await page.keyboard.press('Escape')
      for (const key of [`tab-${scheme}`, `over-${scheme}`]) await probeOk(owner, harbor, ['close-view', key]).catch(() => {})
    })

    // A side panel is checked here for the first time (`a11y.spec.ts` opens none): a view is one way to open it.
    test('a window with a view in a side panel', async ({ context, page }) => {
      await signInTrusted(context, page, daemon)
      const zone = await openView(owner, harbor, 'zone', `desk-${scheme}`)
      await showProject(page, daemon, harbor)
      await showIn(page, 'right', /^Probe panel/)
      await untilReady(page, zone)
      expect(await axe(page), 'panel').toEqual([])
      await probeOk(owner, harbor, ['close-view', `desk-${scheme}`]).catch(() => {})
    })
  })
}

// A page that takes the keyboard without the person's click is paused the second time in one load: the frame
// unloads and the view says so. The probe page, opened with params {"grabFocus":true}, grabs every 100 ms from load.
test('a page that keeps taking the focus is paused, and the owner\'s keys reach the terminal', async ({ context, page }) => {
  const typed = `${daemon.home}/harbor/typed.txt`
  const argv = ['/bin/sh', '-c', `stty -echo; cat > ${typed}`]
  const terminal = await open(owner, harbor, 'typing', { launch: { kind: 'command', argv } })
  const zone = await openView(owner, harbor, 'zone', 'grabber', ['params={"grabFocus":true}'])
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, harbor)
  const v = viewFrame(page, zone)
  const paused = async () => {
    await expect(v.state).toHaveAttribute('data-view-state', 'paused')
    await expect(v.box).toContainText(/Test runtime.s page was paused/)
    await expect(v.box.locator('iframe')).toHaveCount(0)
  }
  // The keys are the owner's once they click the terminal: the page grabs them back, and the second grab pauses it.
  const clickTerminal = async () => {
    await page.getByRole('tab', { name: 'typing' }).click()
    await page.locator('.xterm').first().click()
  }
  const typeInTerminal = async (text: string) => {
    await page.locator('.xterm').first().click()
    await page.keyboard.type(text, { delay: 30 })
    await page.keyboard.press('Enter')
  }
  const terminalGot = () => (existsSync(typed) ? readFileSync(typed, 'utf8') : '')
  await clickTerminal()
  // Chrome since 159 gives a page no keys without a press in that page (ADR 0067): there is nothing to pause it for.
  const refused = await page.evaluate(() => {
    const d = document as unknown as { permissionsPolicy?: { features(): string[] }; featurePolicy?: { features(): string[] } }
    return (d.permissionsPolicy ?? d.featurePolicy)?.features().includes('focus-without-user-activation') ?? false
  })
  if (refused) {
    // The press alone: a click by Playwright looks at the page after it, which the browser takes for an act of the person's.
    const b = (await page.locator('.xterm').first().boundingBox())!
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
    await page.waitForTimeout(300)
    await page.keyboard.type('typed-beside-it', { delay: 30 })
    await page.keyboard.press('Enter')
    await expect.poll(terminalGot).toBe('typed-beside-it\n')
    await probeOk(owner, harbor, ['close-view', 'grabber'])
    await owner.call('terminal.close', { terminal })
    return
  }
  await paused()
  await typeInTerminal('typed-while-paused')
  await expect.poll(terminalGot).toBe('typed-while-paused\n')

  // Show it again loads the page anew; it grabs again and is paused again, and the keys still go where the owner types.
  await v.box.getByRole('button', { name: 'Show it again' }).click()
  await clickTerminal()
  await paused()
  await typeInTerminal('typed-after-showing-again')
  await expect.poll(terminalGot).toBe('typed-while-paused\ntyped-after-showing-again\n')
  await probeOk(owner, harbor, ['close-view', 'grabber'])
  await owner.call('terminal.close', { terminal })
})

test('"Also delete its data and sign-ins" takes the secret with the plugin', async ({ context, page }) => {
  await owner.call('plugin.settings.set', { plugin: RUNTIME, key: 'token', value: 'qa-secret-1' })
  await expect.poll(async () => (await probeOk(owner, harbor, ['setting', 'token'])).set).toBe(true)

  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${harbor}`)
  await page.goto(`${daemon.url}/settings/plugin/${RUNTIME}`)
  await page.getByRole('button', { name: /^Uninstall/ }).click()
  const dialog = page.getByRole('dialog', { name: /Uninstall Test runtime/ })
  await dialog.getByRole('checkbox', { name: /Also delete its data and sign-ins/ }).check()
  await dialog.getByRole('button', { name: 'Uninstall' }).click()
  await expect.poll(async () => (await owner.call('plugin.list', {})).plugins.some((p) => p.id === RUNTIME)).toBe(false)

  // The same plugin again, from the same folder: no secret is left for it to find.
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.runtime'), [harbor])
  expect((await probeOk(owner, harbor, ['setting', 'token'])).set).toBe(false)
})

test('a view hidden from a guest of all tabs keeps its group\'s name; a guest of some tabs sees no name (ADR 0031)', async () => {
  const p = await freshProject(daemon, owner, 'reef', 2)
  const [t1, t2] = p.tabs as [TerminalId, TerminalId]
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.hidden'), [p.project])
  await owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'into', target: { kind: 'terminal', terminal: t1 } } })
  const group = (await wholeLayout(owner, p.project)).main.find((t) => t.kind === 'group') as ({ kind: 'group' } & Group) | undefined
  expect(group, 'the group of t1 and t2').toBeTruthy()
  await owner.call('layout.rename', { project: p.project, node: group!.id, name: 'Pair of tabs' })
  const named = async (scope: 'all' | 'only') => {
    const guest = await guestClient(daemon, await daemon.invite({ project: p.project, name: 'Wire', scope, tabs: scope === 'only' ? [t1] : [] }))
    const text = JSON.stringify(await guest.call('state.sync', {}))
    guest.close()
    return { name: text.includes('Pair of tabs'), hidden: text.includes(HIDDEN) }
  }
  expect(await named('all'), 'before the view joins').toEqual({ name: true, hidden: false })

  // The hidden plugin's view joins the group.
  const before = new Set((await owner.call('state.sync', {})).views?.map((v) => v.placement))
  await probeOk(owner, p.project, ['open-view', 'tab', 'reef-hidden'], { name: 'probe-hidden' })
  let placement: number | undefined
  await expect
    .poll(async () => (placement = (await owner.call('state.sync', {})).views?.find((v) => v.plugin === HIDDEN && !before.has(v.placement))?.placement))
    .toBeTruthy()
  await owner.call('layout.move', { project: p.project, item: { kind: 'view', placement: placement! }, to: { kind: 'into', target: { kind: 'terminal', terminal: t1 } } })
  const joined = (await wholeLayout(owner, p.project)).main.find((t) => t.kind === 'group') as { kind: 'group' } & Group
  expect(joined.members).toContainEqual({ kind: 'view', placement })

  expect(await named('all'), 'after the hidden view joins').toEqual({ name: true, hidden: false })
  expect(await named('only'), 'a guest of some tabs').toEqual({ name: false, hidden: false })
})
