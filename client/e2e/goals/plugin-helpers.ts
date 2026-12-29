// What the Step 3.3 goal specs share: a daemon with the test plugins, linked and approved over the socket as the
// trusted device; the plugin's own command (`probe`) as the way into its host; the view frames by the hooks listed in
// client/README.md; and the browser signed in as the trusted device with the token file's credential, as this machine's
// own window is. Nothing here reads the client's or the daemon's code: the plugins are in plugins/, public API only.

import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import type { BrowserContext, FrameLocator, Locator, Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { HostStatus, Layout, PluginId, PluginInfo, ProjectId, Staged, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon, type PluginKnobs } from '../fixture.ts'
import { schemeFor } from '../pages.ts'
import { expect } from './helpers.ts'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
/** The repo's test plugins: copied into each test's data, never linked in place (a spec may edit its copy). */
export const PLUGINS = join(ROOT, 'plugins')

export const RUNTIME = 'test.runtime' as PluginId
export const PROVIDER = 'test.provider' as PluginId
export const HIDDEN = 'test.hidden' as PluginId

/** Short waits for the specs: a host stops soon after its last hold, restarts come quickly. Bounded, never zero. */
export const KNOBS: PluginKnobs = { idleMs: 3_000, backoffMs: [200, 400, 800], stopGraceMs: 2_000, readyMs: 10_000 }

export async function pluginDaemon(knobs: PluginKnobs = {}): Promise<Daemon> {
  return startDaemon({ plugins: { ...KNOBS, ...knobs } })
}

// ── Packages and installs ──

/** A copy of one of the test plugins in the daemon's HOME; answers its folder. */
export function copyPlugin(daemon: Daemon, name: string, as = name): string {
  const dir = join(daemon.home, 'plugins', as)
  mkdirSync(dirname(dir), { recursive: true })
  cpSync(join(PLUGINS, name), dir, { recursive: true })
  return dir
}

/** Links a plugin folder as the trusted device and approves what it asks, turning it on in `projects`. The panels it shows
 * there by itself (ADR 0072) are closed again: a spec opens the views it is about, and finds no other in the panels. */
export async function linkAndApprove(daemon: Daemon, dir: string, projects: ProjectId[] = []): Promise<PluginInfo> {
  const trusted = await daemon.trusted()
  const staged: Staged = await trusted.call('plugin.link', { path: dir })
  const first = projects[0]
  const { plugin } = await trusted.call('plugin.approve', { stage: staged.stage, ...(first ? { enableIn: first } : {}) })
  for (const project of projects.slice(1)) await trusted.call('plugin.enable', { plugin: plugin.id, project, on: true })
  for (const v of await viewsOf(trusted))
    if (v.plugin === plugin.id && v.project && projects.includes(v.project)) await trusted.call('view.close', { project: v.project, placement: v.placement })
  return plugin
}

/** The three test plugins, linked from copies, `test.runtime` and `test.provider` on in `projects`. */
export async function installTestPlugins(daemon: Daemon, projects: ProjectId[]) {
  const provider = await linkAndApprove(daemon, copyPlugin(daemon, 'test.provider'), projects)
  const runtime = await linkAndApprove(daemon, copyPlugin(daemon, 'test.runtime'), projects)
  return { provider, runtime }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', encoding: 'utf8' },
  )
}

/** A git repository under `root` holding a copy of a test plugin, tagged; answers its `file://` URL (debug builds
 * take `file://` sources). `edit` changes the copy before the commit. */
export function gitPlugin(root: string, name: string, tag: string, edit?: (dir: string) => void): string {
  const repo = join(root, 'repos', name)
  mkdirSync(repo, { recursive: true })
  cpSync(join(PLUGINS, name), repo, { recursive: true })
  edit?.(repo)
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', `${name} ${tag}`)
  git(repo, 'tag', tag)
  return `file://${repo}`
}

/** The commit a tag of a repo made by gitPlugin points at. */
export function commitOf(url: string, tag: string): string {
  return git(url.slice('file://'.length), 'rev-list', '-n', '1', tag).trim()
}

/** Moves a tag of a repo made by gitPlugin to a new commit (the "tag moved" case). */
export function moveTag(url: string, tag: string) {
  const repo = url.slice('file://'.length)
  writeFileSync(join(repo, 'MOVED'), 'moved\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'moved')
  git(repo, 'tag', '-f', tag)
}

/** An index repository under `root` (`index.json` at the root of its default branch) listing `entries`; answers its
 * URL, for the `indexUrl` knob. */
export function indexRepo(root: string, entries: object[], revoked: object[] = []): string {
  const repo = join(root, 'repos', 'index')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'index.json'), `${JSON.stringify({ version: 1, plugins: entries, revoked }, null, 2)}\n`)
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'index')
  return `file://${repo}`
}

// ── The probe ──

/** The probe's answer: JSON of any shape; each spec reads the fields it asked for. */
// oxlint-disable-next-line no-explicit-any
export type ProbeAnswer = { ok: boolean; error?: { code: string; reason?: string | null; message: string } } & Record<string, any>

let runs = 0

/** Runs `probe <argv>` (or another plugin command) in `project`, as an owner connection does; answers its JSON. */
export async function probe(
  client: Client,
  project: ProjectId,
  argv: string[],
  opts: { name?: string; stdin?: Uint8Array } = {},
): Promise<ProbeAnswer> {
  const r = await client.call('command.run', {
    run: ++runs,
    name: opts.name ?? 'probe',
    argv,
    ...(opts.stdin ? { stdin: Buffer.from(opts.stdin).toString('base64') } : {}),
    // Where `aloft` ran: an absolute folder. The probe's verbs do not read it.
    cwd: '/',
    project,
  })
  const out = Buffer.from(r.stdout, 'base64').toString('utf8').trim()
  try {
    return JSON.parse(out) as ProbeAnswer
  } catch {
    throw new Error(`probe ${argv.join(' ')} answered no JSON (code ${r.code}): ${out}\n${Buffer.from(r.stderr, 'base64')}`)
  }
}

/** Like probe, but the answer must be ok. */
export async function probeOk(client: Client, project: ProjectId, argv: string[], opts: { name?: string } = {}) {
  const a = await probe(client, project, argv, opts)
  if (!a.ok) throw new Error(`probe ${argv.join(' ')}: ${JSON.stringify(a.error)}`)
  return a
}

// ── Hosts and views, as the daemon holds them ──

export async function hosts(client: Client, plugin: PluginId): Promise<HostStatus[]> {
  return (await client.call('plugin.status', { plugin })).hosts
}

/** Waits until the plugin's hosts pass `check`; answers them. */
export async function untilHosts(
  client: Client,
  plugin: PluginId,
  check: (hosts: HostStatus[]) => boolean,
  message: string,
): Promise<HostStatus[]> {
  let last: HostStatus[] = []
  await expect
    .poll(
      async () => {
        last = await hosts(client, plugin)
        return check(last)
      },
      { message },
    )
    .toBe(true)
  return last
}

export async function viewsOf(client: Client): Promise<ViewInfo[]> {
  return (await client.call('state.sync', {})).views ?? []
}

/** A project's whole layout, its view leaves included (`layoutOf` of the layout goals keeps only terminals). */
export async function wholeLayout(client: Client, project: ProjectId): Promise<Layout> {
  const found = (await client.call('state.sync', {})).layouts.find((l) => l.project === project)
  if (!found) throw new Error(`no layout for ${project}`)
  return found.layout
}

// ── The page ──

/** Signs the browser in as the trusted device: the token file's credential, kept where the client keeps an owner's,
 * then the main window. Every page of the context is the trusted device. */
export async function signInTrusted(context: BrowserContext, page: Page, daemon: Daemon) {
  const token = daemon.localToken()
  await context.addInitScript(
    ([origin, credential]) => {
      // Only the window itself: this runs in every frame too, and a sandboxed view frame has the daemon's address but no
      // storage (reading it throws there, which is the test's own error, not the page's).
      if (window !== window.top || location.origin !== origin) return
      if (!localStorage.getItem('agentloft.owner')) localStorage.setItem('agentloft.owner', credential)
    },
    [daemon.url, token] as const,
  )
  await schemeFor(context, daemon)
  await page.goto(daemon.url)
  await expect(page.getByRole('banner')).toBeVisible()
  await page.evaluate(async () => void (await document.fonts.ready))
}

/** The element that holds a view's frame (`data-placement`), the one that says its state (`data-view-state`, on the
 * frame's body inside it), and the page inside it. */
export function viewFrame(page: Page | Locator, placement: number): { box: Locator; state: Locator; page: FrameLocator } {
  const box = page.locator(`[data-placement="${placement}"]`)
  const state = box.locator('xpath=self::*[@data-view-state]').or(box.locator('[data-view-state]')).first()
  const frame = box.locator('xpath=self::iframe').or(box.locator('iframe')).first()
  return { box, state, page: frame.contentFrame() }
}

/** A plugin's button in its place: `data-action="<plugin>/<action>"`. */
export function actionButton(where: Page | Locator, plugin: string, action: string): Locator {
  return where.locator(`[data-action="${plugin}/${action}"]`)
}

/** An output of the probe panel, by its label. */
export function shown(panel: FrameLocator, label: string): Locator {
  return panel.getByRole('status', { name: label, exact: true }).or(panel.getByLabel(label, { exact: true }))
}

/** Opens `test.runtime`'s panel in `host` through the probe; answers its placement, read from the daemon's views when
 * the handle does not carry it. */
export async function openView(
  owner: Client,
  project: ProjectId,
  host: 'zone' | 'tab' | 'overlay' | 'slot',
  key: string,
  extra: string[] = [],
): Promise<number> {
  const before = new Set((await viewsOf(owner)).map((v) => v.placement))
  const a = await probeOk(owner, project, ['open-view', host, key, ...extra])
  if (typeof a.placement === 'number') return a.placement
  let found: number | undefined
  await expect
    .poll(async () => {
      found = (await viewsOf(owner)).find((v) => v.plugin === RUNTIME && !before.has(v.placement))?.placement
      return found !== undefined
    }, { message: `the ${host} view ${key} is placed` })
    .toBe(true)
  return found!
}

/** Goes to a project's window and waits until the view's page is up (`data-view-state="ready"`). */
export async function showProject(page: Page, daemon: Daemon, project: ProjectId) {
  await page.goto(`${daemon.url}/p/${project}`)
  await expect(page.getByRole('banner')).toBeVisible()
}

export async function untilReady(page: Page | Locator, placement: number) {
  const v = viewFrame(page, placement)
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await expect(shown(v.page, 'Host')).not.toHaveText('…')
  return v
}
