// Goal 25: a plugin's skills are there in an agent's session, with nothing written to `~/.claude` or `~/.codex`.
//
// `test.sender` carries one skill (`skills/qa-probe`). A skill is text only: one with a binary file or a link in it is
// left out whole (its linked copy here is edited in place to show it). The test adapter gives the stand-in the skill folder agentloft built (`--skills`) and a home of its
// own (`QA_HOME`: one file linked from `~/.qa`, one copied); the stand-in lists both. Every test checks that the
// seeded dot folders in HOME and the projects' `.claude/` and `.codex/` are as they were. Through the bundled
// adapters the stand-in runs as Claude (skills from `--plugin-dir`) and as Codex (from `$CODEX_HOME/skills/`, a home
// agentloft keeps).

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { freshProject } from './layout-helpers.ts'
import { PLUGINS, pluginDaemon } from './plugin-helpers.ts'
import {
  AGENT,
  BUNDLED,
  BUNDLED_ROOTS,
  approveBundled,
  installAgentPlugins,
  openAgent,
  seedHome,
  standInFile,
  standInSessions,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let other: ProjectId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
  other = (await freshProject(daemon, owner, 'quay', 0)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`, `${daemon.home}/quay`])
  await installAgentPlugins(daemon, [project])
  // The agent's plugin is on in quay too; the sender is not.
  await owner.call('plugin.enable', { plugin: AGENT, project: other, on: true })
  await approveBundled(daemon, [project, other])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

/** Starts the test agent (or `agent`) in `where`; answers the stand-in's session once it waits. */
async function start(where: ProjectId, title: string, agent = 'qa'): Promise<string> {
  return (await started(where, title, agent)).session
}

async function started(where: ProjectId, title: string, agent = 'qa') {
  const before = standInSessions(daemon).length
  const t = await openAgent(owner, where, agent, title)
  await untilStatus(owner, t, 'waiting')
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  return { t, session: standInSessions(daemon).at(-1)! }
}

/** Core's own skills, in every agent's session. */
const CORE = ['agentloft.browser', 'agentloft.files', 'agentloft.rooms']

/** The folder the agent was given its skills in (`--skills`). */
function skillsDir(session: string): string {
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  const i = argv.indexOf('--skills')
  expect(i, 'the agent was given a skill folder').toBeGreaterThan(-1)
  return argv[i + 1]!
}

/** Every file under `dir`, as `path kind`, never following a link. */
function tree(dir: string, at = ''): string[] {
  return readdirSync(join(dir, at)).flatMap((name) => {
    const rel = at ? `${at}/${name}` : name
    const st = lstatSync(join(dir, rel))
    if (st.isSymbolicLink()) return [`${rel} link`]
    if (st.isDirectory()) return [`${rel}/`, ...tree(dir, rel)]
    return [`${rel} file`]
  })
}

test('a plugin’s skill is in the agent’s session, from a folder agentloft keeps, not the person’s dot folders', async () => {
  const session = await start(project, 'skilled')
  expect(standInFile(daemon, session, 'skills.json')).toEqual([...CORE, 'test.sender.qa-probe'])
  const dir = skillsDir(session)
  expect(dir.startsWith(daemon.home + '/.claude') || dir.startsWith(daemon.home + '/.codex')).toBe(false)
  expect(dir.startsWith(daemon.home + '/harbor')).toBe(false)
  const skill = readdirSync(dir).includes('skills') ? join(dir, 'skills', 'test.sender.qa-probe') : join(dir, 'test.sender.qa-probe')
  expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toBe(readFileSync(join(PLUGINS, 'test.sender', 'skills', 'qa-probe', 'SKILL.md'), 'utf8'))
})

test('a skill with a file that is not text, or with a link, is left out whole; fixed, it is back', async () => {
  // The linked copy of the sender, edited in place.
  const skill = join(daemon.home, 'plugins', 'test.sender', 'skills', 'qa-probe')
  writeFileSync(join(skill, 'logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0xfe]))
  try {
    expect(standInFile(daemon, await start(project, 'binary'), 'skills.json')).toEqual(CORE)
  } finally {
    rmSync(join(skill, 'logo.bin'))
  }
  // A link inside the package (one out of it is refused when the plugin is linked).
  symlinkSync('SKILL.md', join(skill, 'again.md'))
  try {
    expect(standInFile(daemon, await start(project, 'linked'), 'skills.json')).toEqual(CORE)
  } finally {
    rmSync(join(skill, 'again.md'))
  }
  const session = await start(project, 'fixed')
  expect(standInFile(daemon, session, 'skills.json')).toEqual([...CORE, 'test.sender.qa-probe'])
  // What the agent got holds no link and only the skill's own files.
  const listed = tree(skillsDir(session))
  expect(listed.filter((l) => l.endsWith(' link'))).toEqual([])
  expect(listed.filter((l) => l.endsWith(' file')).map((l) => l.split('/').at(-1))).toEqual([...CORE, 'the probe'].map(() => 'SKILL.md file'))
})

test('a plugin that is off in the project brings no skill there', async () => {
  const session = await start(other, 'no-sender')
  expect(standInFile(daemon, session, 'skills.json')).toEqual(CORE)
})

test('the agent’s home is its own: the person’s file linked, their config copied, both read from HOME', async () => {
  const session = await start(project, 'homed')
  const listing = standInFile(daemon, session, 'home.json') as Record<string, { link?: string; text?: string; dir?: boolean }>
  expect(listing['auth.json']).toEqual({ link: join(daemon.home, '.qa', 'auth.json') })
  expect(listing['config.toml']?.text).toBe(readFileSync(join(daemon.home, '.qa', 'config.toml'), 'utf8'))
  // The home is under agentloft's data, not in HOME.
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  expect(argv).toContain('--home-env')
})

const PROBE_SKILL = () => readFileSync(join(PLUGINS, 'test.sender', 'skills', 'qa-probe', 'SKILL.md'), 'utf8')
const inDotFolders = (dir: string) => ['.claude', '.codex', 'harbor', 'quay'].some((d) => dir.startsWith(join(daemon.home, d)))

test('Claude, through its bundled adapter, gets the skill in a plugin folder agentloft keeps', async () => {
  const session = await start(project, 'claude skilled', 'claude')
  expect(standInFile(daemon, session, 'skills.json')).toEqual([...CORE, 'test.sender.qa-probe'])
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  const dir = argv[argv.indexOf('--plugin-dir') + 1]!
  expect(inDotFolders(dir), dir).toBe(false)
  const skill = tree(dir).find((l) => l.endsWith('test.sender.qa-probe/SKILL.md file'))
  expect(skill, 'the skill is in the plugin folder').toBeTruthy()
  expect(readFileSync(join(dir, skill!.replace(/ file$/, '')), 'utf8')).toBe(PROBE_SKILL())
  // Where the sender is off, none.
  expect(standInFile(daemon, await start(other, 'claude no sender', 'claude'), 'skills.json')).toEqual(CORE)
})

test('Codex, through its bundled adapter, gets the skill in its own home, with the person’s sign-in linked', async () => {
  const { t, session } = await started(project, 'codex skilled', 'codex')
  expect(standInFile(daemon, session, 'skills.json')).toEqual([...CORE, 'test.sender.qa-probe'])
  const codexHome = join(daemon.dataDir, 'agents', 'agentloft.codex', 'homes', String(t))
  expect(readFileSync(join(codexHome, 'skills', 'test.sender.qa-probe', 'SKILL.md'), 'utf8')).toBe(PROBE_SKILL())
  expect(readlinkSync(join(codexHome, 'auth.json'))).toBe(join(daemon.home, '.codex', 'auth.json'))
  expect(standInFile(daemon, await start(other, 'codex no sender', 'codex'), 'skills.json')).toEqual(CORE)
})

test('the bundled adapters leave out a skill with a link, as the test adapter does', async () => {
  const skill = join(daemon.home, 'plugins', 'test.sender', 'skills', 'qa-probe')
  symlinkSync('SKILL.md', join(skill, 'again.md'))
  try {
    for (const { agent } of BUNDLED) expect(standInFile(daemon, await start(project, `${agent} linked`, agent), 'skills.json'), agent).toEqual(CORE)
  } finally {
    rmSync(join(skill, 'again.md'))
  }
})
