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
import type { HostStatus, PluginId, PluginInfo, ProjectId, Staged, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon, type PluginKnobs } from '../fixture.ts'
import { expect } from './helpers.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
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

/** Links a plugin folder as the trusted device and approves what it asks, turning it on in `projects`. */
export async function linkAndApprove(daemon: Daemon, dir: string, projects: ProjectId[] = []): Promise<PluginInfo> {
  const trusted = await daemon.trusted()
  const staged: Staged = await trusted.call('plugin.link', { path: dir })
  const { plugin } = await trusted.call('plugin.approve', { stage: staged.stage, enableIn: projects[0] })
  for (const project of projects.slice(1)) await trusted.call('plugin.enable', { plugin: plugin.id, project, on: true })
  return plugin
}

/** The three test plugins, linked from copies, `test.runtime` and `test.provider` on in `projects`. */
export async function installTestPlugins(daemon: Daemon, projects: ProjectId[]) {
  const provider = await linkAndApprove(daemon, copyPlugin(daemon, 'test.provider'), projects)
  const runtime = await linkAndApprove(daemon, copyPlugin(daemon, 'test.runtime'), projects)
  return { provider, runtime }
}

/** A git repository holding a copy of a test plugin, tagged; answers its `file://` URL (debug builds only). */
export function gitPlugin(daemon: Daemon, name: string, tag: string, edit?: (dir: string) => void): string {
  const repo = join(daemon.home, 'repos', name)
  mkdirSync(repo, { recursive: true })
  cpSync(join(PLUGINS, name), repo, { recursive: true })
  edit?.(repo)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd: repo,
      stdio: 'pipe',
    })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', `${name} ${tag}`)
  git('tag', tag)
  return `file://${repo}`
}

/** Moves a tag of a repo made by gitPlugin to a new commit (the "tag moved" case). */
export function moveTag(url: string, tag: string) {
  const repo = url.slice('file://'.length)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', ...args], { cwd: repo, stdio: 'pipe' })
  writeFileSync(join(repo, 'MOVED'), 'moved\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'moved')
  git('tag', '-f', tag)
}

/** An index repository (`index.json` at the root of its default branch) listing `entries`; answers its URL. */
export function indexRepo(daemon: Daemon, entries: object[], revoked: object[] = []): string {
  const repo = join(daemon.home, 'repos', 'index')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'index.json'), `${JSON.stringify({ version: 1, plugins: entries, revoked }, null, 2)}\n`)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd: repo,
      stdio: 'pipe',
    })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', 'index')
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
    stdin: opts.stdin ? Buffer.from(opts.stdin).toString('base64') : undefined,
    cwd: '',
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

// ── The page ──

/** Signs the browser in as the trusted device: the token file's credential, kept where the client keeps an owner's,
 * then the main window. Every page of the context is the trusted device. */
export async function signInTrusted(context: BrowserContext, page: Page, daemon: Daemon) {
  const token = daemon.localToken()
  await context.addInitScript(
    ([origin, credential]) => {
      if (location.origin === origin && !localStorage.getItem('agentloft.owner')) localStorage.setItem('agentloft.owner', credential)
    },
    [daemon.url, token] as const,
  )
  await page.goto(daemon.url)
  await expect(page.getByRole('banner')).toBeVisible()
  await page.evaluate(async () => void (await document.fonts.ready))
}

/** The element that holds a view's frame (`data-placement`), and the page inside it. */
export function viewFrame(page: Page | Locator, placement: number): { box: Locator; page: FrameLocator } {
  const box = page.locator(`[data-placement="${placement}"]`)
  const frame = box.locator('xpath=self::iframe').or(box.locator('iframe')).first()
  return { box, page: frame.contentFrame() }
}

/** A plugin's button in its place: `data-action="<plugin>/<action>"`. */
export function actionButton(where: Page | Locator, plugin: string, action: string): Locator {
  return where.locator(`[data-action="${plugin}/${action}"]`)
}

/** An output of the probe panel, by its label. */
export function shown(panel: FrameLocator, label: string): Locator {
  return panel.getByRole('status', { name: label, exact: true }).or(panel.getByLabel(label, { exact: true }))
}
