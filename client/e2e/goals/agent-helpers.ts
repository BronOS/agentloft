// What the Step 3.4 goal specs share: the test agent and the test sender linked and set up, the stand-in agent's
// files, and the throwaway HOME seeded with an agent CLI's dot folders and hashed before and after, so a spec fails on
// any change to `~/.claude`, `~/.codex`, `~/.claude.json`, `~/.cache` or a project's `.claude/`/`.codex/`. Nothing here
// reads the client's or the daemon's code: the plugins are in plugins/, the stand-in in testkit/, public API only.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId, TabAgent, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect } from './helpers.ts'
import { copyPlugin, linkAndApprove, probe, type ProbeAnswer } from './plugin-helpers.ts'
import type { Frame, Page } from '@playwright/test'

export const AGENT = 'test.agent' as PluginId
export const SENDER = 'test.sender' as PluginId
/** The test agent's id, as the + menu lists it. */
export const QA = 'qa'

// ── The seeded HOME ──

/** The person's agent dot folders, as a person with both CLIs signed in has them (dummy values). `inline`: the Codex
 * config keeps its tables inline, which a text append would break. */
export function seedHome(home: string, project: string, opts: { inline?: boolean } = {}) {
  const put = (rel: string, text: string) => {
    const file = join(home, rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, text)
  }
  put('.claude/settings.json', JSON.stringify({ model: 'qa-model', hooks: {} }, null, 2))
  put('.claude.json', JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }, null, 2))
  put(
    '.codex/config.toml',
    opts.inline
      ? `model = "qa-model"\nmcp_servers = { qa = { command = "true" } }\nprojects = { "${project}" = { trust_level = "trusted" } }\n`
      : `model = "qa-model"\n\n[mcp_servers.qa]\ncommand = "true"\n\n[projects."${project}"]\ntrust_level = "trusted"\n\n[hooks]\n`,
  )
  put('.codex/auth.json', JSON.stringify({ tokens: { access_token: 'qa-dummy-access' } }))
  put('.cache/qa/keep.txt', 'a cache file\n')
  // The test agent's home: one file linked, one copied.
  put('.qa/auth.json', JSON.stringify({ token: 'qa-dummy-auth' }))
  put('.qa/config.toml', 'mode = "qa"\n\n[table]\nkey = 1\n')
}

/** The trees a spec must leave as they were, under `home`, and each project folder's own `.claude/` and `.codex/`. */
export function watchedTrees(home: string, projects: string[]): string[] {
  const own = ['.claude', '.codex', '.claude.json', '.cache', '.qa'].map((p) => join(home, p))
  return [...own, ...projects.flatMap((p) => [join(p, '.claude'), join(p, '.codex')])]
}

/** One line per entry, never following a link: its path, kind, mode, and its content's hash or its link's target. */
export function treeLines(root: string): string[] {
  if (!existsSync(root) && !lstatOrNull(root)) return [`${root} absent`]
  const out: string[] = []
  const walk = (p: string) => {
    const st = lstatSync(p)
    const mode = (st.mode & 0o7777).toString(8)
    if (st.isSymbolicLink()) out.push(`${p} link ${mode} -> ${readlinkSync(p)}`)
    else if (st.isDirectory()) {
      out.push(`${p} dir ${mode}`)
      for (const name of readdirSync(p).toSorted()) walk(join(p, name))
    } else if (st.isFile()) {
      out.push(`${p} file ${mode} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`)
    } else out.push(`${p} other ${mode}`)
  }
  walk(root)
  return out
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/** A snapshot of the watched trees; `check()` fails, naming every line that changed, unless all are as they were. */
export function untouched(home: string, projects: string[]): { check: () => void } {
  const trees = watchedTrees(home, projects)
  const before = trees.flatMap(treeLines)
  return {
    check() {
      const after = trees.flatMap(treeLines)
      const gone = before.filter((l) => !after.includes(l))
      const added = after.filter((l) => !before.includes(l))
      expect({ gone, added }, 'the agent dot folders are as they were').toEqual({ gone: [], added: [] })
    },
  }
}

// ── The plugins ──

/** Links copies of `test.agent` and `test.sender`, both on in `projects`, points the adapter at the stand-in, and keeps
 * the stand-in's files in the daemon's stand-in folder. `editSender` changes the sender's copy before it is linked. */
export async function installAgentPlugins(
  daemon: Daemon,
  projects: ProjectId[],
  opts: { flags?: string[]; editSender?: (dir: string) => void } = {},
) {
  const agent = await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), projects)
  const senderDir = copyPlugin(daemon, 'test.sender')
  opts.editSender?.(senderDir)
  const sender = await linkAndApprove(daemon, senderDir, projects)
  const trusted = await daemon.trusted()
  await trusted.call('plugin.settings.grant', { plugin: AGENT, key: 'agent', value: STAND_IN })
  const project = projects[0]
  if (project) await setAdapter(trusted, project, 'standIn', { state: daemon.standInState, flags: opts.flags ?? [] })
  // Until its adapter has listed the models, an agent started with one is refused (the model is not in its list).
  const listed = async () => {
    const qa = (await trusted.call('agents.list', {})).agents.find((a) => a.id === QA)
    return `${qa?.state ?? 'missing'} ${qa?.models?.length ?? 0} models`
  }
  await expect.poll(listed, { message: 'the test agent is ready with its models', timeout: 20_000 }).toMatch(/^ready [1-9]/)
  return { agent, sender }
}

// ── The bundled adapters ──

/** The adapters agentloft ships, by the label each gives its agent (the default + menu entry's title too), each
 * driving the stand-in as that CLI: the test PATH's `claude` and `codex` are wrappers that run it (`fixture.ts`). */
export const BUNDLED = [
  { plugin: 'agentloft.claude' as PluginId, agent: 'claude', label: 'Claude Code' },
  { plugin: 'agentloft.codex' as PluginId, agent: 'codex', label: 'Codex' },
] as const
/** The daemon's `bundledRoots` knob: the repo's bundled plugins. */
export const BUNDLED_ROOTS = [join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bundled')]

/** Approves both bundled adapters as a person does from Settings, on in `projects`, and waits until both found their
 * CLI ready. */
export async function approveBundled(daemon: Daemon, projects: ProjectId[]) {
  const trusted = await daemon.trusted()
  const [first, ...rest] = projects
  for (const { plugin } of BUNDLED) {
    const { stage } = await trusted.call('plugin.stage', { source: { kind: 'bundled', id: plugin } })
    await trusted.call('plugin.approve', { stage, ...(first ? { enableIn: first } : {}) })
    for (const project of rest) await trusted.call('plugin.enable', { plugin, project, on: true })
  }
  const states = async () => {
    const { agents } = await trusted.call('agents.list', {})
    return BUNDLED.map(({ agent }) => `${agent} ${agents.find((a) => a.id === agent)?.state ?? 'missing'}`)
  }
  await expect.poll(states, { message: 'both bundled adapters find their CLI', timeout: 20_000 }).toEqual(['claude ready', 'codex ready'])
}

/** A plugin command, tried again (at most 5 times) while its backend is starting or stopping: the daemon then answers
 * `unavailable` with a time to retry after, as `aloft` would wait. */
async function command(client: Client, project: ProjectId, name: string, argv: string[]): Promise<ProbeAnswer> {
  for (let tries = 1; ; tries++) {
    try {
      return await probe(client, project, argv, { name })
    } catch (e) {
      const retryMs = (e as { code?: string; retryMs?: number }).code === 'unavailable' ? ((e as { retryMs?: number }).retryMs ?? 200) : null
      if (retryMs === null || tries >= 5) throw e
      await new Promise((r) => setTimeout(r, Math.min(retryMs, 2_000)))
    }
  }
}

/** `qa-agent <argv>` in `project`, as an owner connection runs it. */
export function qaAgent(client: Client, project: ProjectId, argv: string[]): Promise<ProbeAnswer> {
  return command(client, project, 'qa-agent', argv)
}

/** `qa-send <argv>` in `project`. */
export function qaSend(client: Client, project: ProjectId, argv: string[]): Promise<ProbeAnswer> {
  return command(client, project, 'qa-send', argv)
}

/** Changes what the test adapter answers (`qa-agent set`); `undefined` puts the default back. */
export async function setAdapter(client: Client, project: ProjectId, key: string, value?: unknown) {
  const a = await qaAgent(client, project, value === undefined ? ['set', key] : ['set', key, JSON.stringify(value)])
  if (!a.ok) throw new Error(`qa-agent set ${key}: ${JSON.stringify(a.error)}`)
}

// ── The agent's tab and the stand-in's files ──

/** The tab's agent, as the daemon sends it. */
export async function agentOf(client: Client, terminal: TerminalId): Promise<TabAgent | null | undefined> {
  const tab = (await client.call('state.sync', {})).tabs.find((t) => t.terminal === terminal)
  return tab?.agent
}

/** Waits until the tab's agent has this status; answers it. */
export async function untilStatus(client: Client, terminal: TerminalId, status: TabAgent['status'], timeout = 15_000) {
  let last: TabAgent | null | undefined
  await expect
    .poll(
      async () => {
        last = await agentOf(client, terminal)
        return last?.status
      },
      { message: `terminal ${terminal} is ${status}`, timeout },
    )
    .toBe(status)
  return last!
}

/** The session ids the stand-in started or resumed, oldest first (its `pids/` files). */
export function standInSessions(daemon: Daemon): string[] {
  const dir = join(daemon.standInState, 'pids')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((pid) => ({ pid, at: lstatSync(join(dir, pid)).mtimeMs, id: readFileSync(join(dir, pid), 'utf8') }))
    .toSorted((a, b) => a.at - b.at)
    .map((s) => s.id)
}

/** A stand-in log (`paste.log`, `hooks.log`, `tools.log`) as its JSON lines. */
export function standInLog(daemon: Daemon, session: string, file: string): Record<string, unknown>[] {
  const path = join(daemon.standInState, session, file)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

/** A stand-in JSON file (`skills.json`, `home.json`, `argv.json`), or null before it is written. */
export function standInFile(daemon: Daemon, session: string, file: string): unknown {
  const path = join(daemon.standInState, session, file)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

/** Types a line into a terminal over the sdk, as another window would (attached first, as a viewer must be), Enter
 * included. */
export async function typeLine(client: Client, terminal: TerminalId, line: string) {
  await client.call('terminal.attach', { terminal, cols: 100, rows: 30 })
  await client.call('terminal.input', { terminal, data: `${line}\r` })
}

/** Starts the test agent in `project` over the sdk; answers its terminal. */
export function openQa(client: Client, project: ProjectId, title: string, o: { model?: string; effort?: string } = {}) {
  return openAgent(client, project, QA, title, o)
}

/** Starts `agent` (`qa`, `claude` or `codex`) in `project` over the sdk; answers its terminal. */
export async function openAgent(
  client: Client,
  project: ProjectId,
  agent: string,
  title: string,
  o: { model?: string; effort?: string } = {},
) {
  const launch = { kind: 'agent' as const, agent, ...o }
  return (await client.call('terminal.open', { project, launch, title, cols: 100, rows: 30 })).terminal
}

/** The stand-in processes that ran `session`, oldest first (its `pids/` files). */
export function standInPids(daemon: Daemon, session: string): number[] {
  const dir = join(daemon.standInState, 'pids')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((pid) => readFileSync(join(dir, pid), 'utf8') === session)
    .map((pid) => ({ pid: Number(pid), at: lstatSync(join(dir, pid)).mtimeMs }))
    .toSorted((a, b) => a.at - b.at)
    .map((p) => p.pid)
}

/** Whether a process is still there. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Types a line into the agent's terminal and waits until the stand-in has finished that turn (after its hook that
 * begins a turn, `busy` for the test adapter and `UserPromptSubmit` as Claude or Codex, the one that ends it, `waiting`
 * or `Stop`) and the tab shows it waiting. A hook is logged only after it has run, so that of the agent's start may come
 * into the log when the tab waits already: it ends no turn. */
export async function turn(client: Client, daemon: Daemon, terminal: TerminalId, session: string, line: string) {
  const events = () => standInLog(daemon, session, 'hooks.log').map((l) => l.event as string)
  const before = events().length
  await typeLine(client, terminal, line)
  const ended = () => {
    const since = events().slice(before)
    const begun = since.findIndex((e) => e === 'busy' || e === 'UserPromptSubmit')
    return begun >= 0 && since.slice(begun).some((e) => e === 'waiting' || e === 'Stop')
  }
  await expect.poll(ended, { message: `the turn "${line}" ends` }).toBe(true)
  await untilStatus(client, terminal, 'waiting')
}

/** Drags the mouse across `text` in `frame` (a plugin page or the page itself), as a person selects a passage. */
export async function selectText(page: Page, frame: Frame, text: string) {
  // Past an overlay's opening motion: the frame stays put between two reads.
  const element = frame.parentFrame() ? await frame.frameElement() : null
  const where = async () => JSON.stringify(element ? await element.boundingBox() : null)
  await expect
    .poll(async () => {
      const a = await where()
      await page.waitForTimeout(150)
      return a === (await where())
    })
    .toBe(true)
  const r = await frame.evaluate((t) => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const i = n.textContent!.indexOf(t)
      if (i < 0) continue
      const range = document.createRange()
      range.setStart(n, i)
      range.setEnd(n, i + t.length)
      const rects = range.getClientRects()
      const a = rects[0]!
      const b = rects[rects.length - 1]!
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 }
    }
    return null
  }, text)
  if (!r) throw new Error(`no "${text}" in the page`)
  const box = element ? (await element.boundingBox())! : { x: 0, y: 0 }
  await page.mouse.move(box.x + r.x1, box.y + r.y1)
  await page.mouse.down()
  await page.mouse.move(box.x + r.x2, box.y + r.y2, { steps: 8 })
  await page.mouse.up()
}
