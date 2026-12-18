// QA for the plugin screens, beyond the goals: they pass axe as the rest of the client does (both schemes), and the
// uninstall dialog's "Also delete its data and sign-ins" really takes the plugin's secret with it (D13).

import AxeBuilder from '@axe-core/playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { expect, test, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { freshProject } from './goals/layout-helpers.ts'
import {
  copyPlugin,
  gitPlugin,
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
      await untilReady(page, zone)
      expect(await axe(page), 'panel').toEqual([])
      await probeOk(owner, harbor, ['close-view', `desk-${scheme}`]).catch(() => {})
    })
  })
}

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
