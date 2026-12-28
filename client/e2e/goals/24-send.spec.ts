// Goal 24: text sent to an agent (by a plugin, by another agent through a plugin's command, or with the "Send to
// agent" popover) is delivered only when it waits, queued while it is busy, refused when it starts with `/`, `!` or `#`
// (or the adapter's own `@`); the sender learns delivered, dropped or refused.
//
// The senders: `test.agent`'s command (`qa-agent send`, a plugin's ctx.agents.send), the stand-in running
// `aloft qa-send` in its own terminal (another agent through `test.sender`'s command), and `test.sender`'s panel. What
// reached the agent is the stand-in's paste log: one bracketed paste per delivered text, then its Enter. The bundled
// Claude and Codex adapters run the stand-in as that CLI; as Codex does by default, it drops every TOKEN variable from
// its tools and hooks.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted, viewFrame } from './plugin-helpers.ts'
import {
  AGENT,
  BUNDLED,
  BUNDLED_ROOTS,
  SENDER,
  agentOf,
  approveBundled,
  installAgentPlugins,
  openAgent,
  qaAgent,
  qaSend,
  seedHome,
  setAdapter,
  standInLog,
  standInSessions,
  turn,
  typeLine,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
/** A shell tab: the palette's keys are pressed there, never in an agent's prompt. */
let shell: TerminalId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  ctrlKeysEverywhere(daemon)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const fresh = await freshProject(daemon, owner, 'harbor', 1)
  project = fresh.project
  shell = fresh.tabs[0]!
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  await approveBundled(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

type Outcome = { id: string; terminal: TerminalId; outcome: 'delivered' | 'dropped' | 'refused'; reason?: string }

/** A started test agent (or `kind`), waiting: its terminal and the stand-in's session. */
async function agent(title: string, kind = 'qa'): Promise<{ t: TerminalId; session: string }> {
  const before = standInSessions(daemon).length
  const t = await openAgent(owner, project, kind, title)
  await untilStatus(owner, t, 'waiting')
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  return { t, session: standInSessions(daemon).at(-1)! }
}

/** The texts the agent got as bracketed pastes, in order. */
const pastes = (session: string) =>
  standInLog(daemon, session, 'paste.log')
    .filter((l) => 'paste' in l)
    .map((l) => l.paste)

/** `qa-agent send`: answers the send's id, or the error when the send itself is refused. */
async function plugSend(t: TerminalId, text: string, wait = 0) {
  return qaAgent(owner, project, ['send', String(t), text, ...(wait ? [`wait=${wait}`] : [])])
}

/** What a plugin heard of a send, by its id, once it heard it. */
async function heard(via: (c: Client, p: ProjectId, a: string[]) => ReturnType<typeof qaAgent>, id: string): Promise<Outcome> {
  let found: Outcome | undefined
  await expect
    .poll(async () => {
      const all = ((await via(owner, project, ['outcomes'])).outcomes ?? []) as { via: string; outcome: Outcome }[]
      found = all.find((o) => o.via === 'handle' && o.outcome.id === id)?.outcome
      return found !== undefined
    }, { message: `the sender hears what came of ${id}` })
    .toBe(true)
  return found!
}

/** Keeps the agent working for a while: a turn the stand-in spends asleep (Esc ends it). */
async function busy(t: TerminalId, ms = 60_000) {
  await typeLine(owner, t, `sleep ${ms}`)
  await untilStatus(owner, t, 'busy')
}

test('a plugin’s text is delivered while the agent waits, as one paste and its Enter', async () => {
  const { t, session } = await agent('waits')
  const sent = await plugSend(t, 'hello from a plugin', 10_000)
  expect(sent.outcome).toMatchObject({ terminal: t, outcome: 'delivered' })
  expect(await heard(qaAgent, sent.id)).toMatchObject({ outcome: 'delivered' })
  await expect.poll(() => pastes(session)).toEqual(['hello from a plugin'])
  // The paste was submitted: the agent took it as a turn.
  await untilStatus(owner, t, 'waiting')
  await expect.poll(() => standInLog(daemon, session, 'paste.log').filter((l) => 'submit' in l).length).toBe(1)
})

test('while the agent works, texts wait in order, the tab says how many, and go in when it waits', async ({ context, page }) => {
  const { t, session } = await agent('works')
  await busy(t, 6_000)
  const a = await plugSend(t, 'first while busy')
  const b = await plugSend(t, 'second while busy')
  await expect.poll(async () => (await agentOf(owner, t))?.queued).toBe(2)
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  await expect(page.getByRole('main')).toContainText('2 texts wait for works')
  expect(pastes(session)).toEqual([])

  // The turn ends: the texts go in, one turn each, in the order sent.
  expect(await heard(qaAgent, a.id)).toMatchObject({ outcome: 'delivered' })
  expect(await heard(qaAgent, b.id)).toMatchObject({ outcome: 'delivered' })
  // Delivered is when the daemon typed it; the program writes down what it read a moment later.
  await expect.poll(() => pastes(session)).toEqual(['first while busy', 'second while busy'])
  // Each went in at its own prompt: the agent was waiting, not working, when it got it.
  expect(standInLog(daemon, session, 'paste.log').filter((l) => 'submit' in l).map((l) => l.busy)).toEqual([false, false, false])
  await expect(page.getByRole('main')).not.toContainText('wait for works')
})

test('a text that starts with /, !, # or the adapter’s own @ is refused and never reaches the agent', async () => {
  const { t, session } = await agent('refuses')
  for (const text of ['/clear', '!rm -rf .', '# remember this', '@file.txt', ' /clear']) {
    const sent = await plugSend(t, text, 10_000)
    const outcome = sent.ok ? (sent.outcome as Outcome) : { outcome: 'refused', reason: sent.error?.reason }
    expect(outcome, `"${text}"`).toMatchObject({ outcome: 'refused', reason: 'prefix' })
  }
  // A text with that sign later on is fine.
  expect((await plugSend(t, 'see #12 and @me', 10_000)).outcome).toMatchObject({ outcome: 'delivered' })
  await expect.poll(() => pastes(session)).toEqual(['see #12 and @me'])
})

test('a waiting text is dropped when its sender cancels it, when the person clears it, or when the tab closes', async ({ context, page }) => {
  const { t, session } = await agent('drops')
  await busy(t)
  const cancelled = await plugSend(t, 'cancel me')
  await qaAgent(owner, project, ['cancel', cancelled.id])
  expect(await heard(qaAgent, cancelled.id)).toMatchObject({ outcome: 'dropped', reason: 'cancelled' })

  const cleared = await plugSend(t, 'clear me')
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  await page.getByRole('main').getByRole('button', { name: 'Don’t send it' }).click()
  expect(await heard(qaAgent, cleared.id)).toMatchObject({ outcome: 'dropped', reason: 'cleared' })

  const closed = await plugSend(t, 'close with me')
  await owner.call('terminal.close', { terminal: t })
  expect(await heard(qaAgent, closed.id)).toMatchObject({ outcome: 'dropped', reason: 'closed' })
  expect(pastes(session)).toEqual([])
})

test('a waiting text is dropped when its sending plugin goes, or the agent’s adapter is turned off', async () => {
  const { t, session } = await agent('gone')
  await busy(t)
  // test.sender sends, then is turned off in the project: its text has no sender to report to.
  const fromSender = await qaSend(owner, project, [String(t), 'from a sender that goes'])
  expect(fromSender.ok).toBe(true)
  await expect.poll(async () => (await agentOf(owner, t))?.queued).toBe(1)
  await owner.call('plugin.enable', { plugin: SENDER, project, on: false })
  await expect.poll(async () => (await agentOf(owner, t))?.queued).toBe(0)
  await owner.call('plugin.enable', { plugin: SENDER, project, on: true })

  // The adapter itself is turned off here: what waited for its agent is dropped, and the sender told why.
  const forAdapter = await qaSend(owner, project, [String(t), 'for an adapter that goes'])
  await expect.poll(async () => (await agentOf(owner, t))?.queued).toBe(1)
  await owner.call('plugin.enable', { plugin: AGENT, project, on: false })
  try {
    expect(await heard(qaSend, forAdapter.id)).toMatchObject({ outcome: 'dropped', reason: 'adapterOff' })
  } finally {
    await owner.call('plugin.enable', { plugin: AGENT, project, on: true })
  }
  expect(pastes(session)).toEqual([])
})

test('another agent sends through a plugin’s command, and the plugin knows which agent asked', async () => {
  const b = await agent('receiver')
  const a = await agent('sender')
  await turn(owner, daemon, a.t, a.session, `run aloft qa-send ${b.t} 'hello from agent A' wait=10000`)
  const ran = standInLog(daemon, a.session, 'tools.log').at(-1) as { out: string; code: number }
  expect(ran.code).toBe(0)
  const answer = JSON.parse(ran.out.trim().split('\n').at(-1)!) as { outcome: Outcome; from: { principal: { kind: string; terminal: number } } }
  expect(answer.outcome).toMatchObject({ terminal: b.t, outcome: 'delivered' })
  expect(answer.from.principal).toEqual({ kind: 'agent', terminal: a.t })
  await expect.poll(() => pastes(b.session)).toEqual(['hello from agent A'])
})

/** Runs `aloft qa-agent who` as a tool of the agent, with the names of the variables holding `TOKEN` it had; answers
 * both. */
async function whoAsTool(a: { t: TerminalId; session: string }) {
  await turn(owner, daemon, a.t, a.session, `run env | sed -n 's/=.*//; /TOKEN/p'; aloft qa-agent who`)
  const ran = standInLog(daemon, a.session, 'tools.log').at(-1) as { out: string; code: number }
  expect(ran.code).toBe(0)
  const lines = ran.out.trim().split('\n')
  return { tokens: lines.slice(0, -1), who: JSON.parse(lines.at(-1)!) as { from: { principal: unknown } } }
}

test('an agent whose tool calls run without its token is still that terminal’s agent', async () => {
  // As agentloft starts it, an agent's tools have its token.
  const withToken = await agent('tokened')
  const control = await whoAsTool(withToken)
  expect(control.tokens.length, 'an agent’s tools get a token variable').toBeGreaterThan(0)
  expect(control.who.from.principal).toEqual({ kind: 'agent', terminal: withToken.t })

  // One that drops every TOKEN variable from its tools and hooks, as Codex does by default.
  await setAdapter(owner, project, 'standIn', { state: daemon.standInState, flags: ['--strip-token', 'both'] })
  try {
    const a = await agent('tokenless')
    const stripped = await whoAsTool(a)
    expect(stripped.tokens).toEqual([])
    expect(stripped.who.from.principal).toEqual({ kind: 'agent', terminal: a.t })
    // Its hooks went through the same way, and set its status.
    expect(standInLog(daemon, a.session, 'hooks.log').every((l) => l.code === 0)).toBe(true)
  } finally {
    await setAdapter(owner, project, 'standIn', { state: daemon.standInState, flags: [] })
  }
})

test('a draft typed in the agent’s prompt holds a text until the person sends or clears it', async ({ context, page }) => {
  const { t, session } = await agent('draft')
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type('half a thought')

  const sent = await plugSend(t, 'after the draft')
  await expect.soft.poll(async () => (await agentOf(owner, t))?.why, { timeout: 3_000 }).toBe('waitingForDraft')
  await expect.soft(page.getByRole('main')).toContainText('1 text waits for draft: waiting for your draft', { timeout: 3_000 })
  expect(pastes(session)).toEqual([])
  // Ctrl-C clears the line: the text goes in.
  await page.keyboard.press('Control+c')
  expect(await heard(qaAgent, sent.id)).toMatchObject({ outcome: 'delivered' })
  expect(pastes(session)).toEqual(['after the draft'])
})

/** Opens test.sender's panel from the palette, as its tab; answers its page. */
async function senderPanel(page: Page) {
  await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('sender panel')
  await palette.getByRole('option', { name: /Test sender › Open the sender panel/ }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Sender panel"]') }).first()
  await expect(box).toBeVisible()
  const v = viewFrame(page, Number(await box.getAttribute('data-placement')))
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  return v.page
}

test('the Send to agent popover delivers to the agent the person picks, and the page learns it', async ({ context, page }) => {
  const { session } = await agent('popover')
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const panel = await senderPanel(page)
  await panel.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('region', { name: 'The text from Test sender' })).toHaveText('hello from the panel')
  await pop.getByRole('radio', { name: /popover/ }).check()
  // Send is armed after a moment, so a key meant for something else cannot send.
  await pop.getByRole('button', { name: 'Send to popover' }).click({ timeout: 5_000 })
  await expect(panel.getByLabel('Result')).toHaveText('sent')
  await expect.poll(() => pastes(session)).toEqual(['hello from the panel'])
  await expect
    .poll(async () => ((await qaSend(owner, project, ['outcomes'])).outcomes as { via: string; outcome: Outcome }[]).filter((o) => o.via === 'views.onSendOutcome').map((o) => o.outcome).at(-1))
    .toMatchObject({ outcome: 'delivered' })
  // The person sees it too.
  await expect(pop).toContainText(/Delivered to popover at \d{1,2}:\d\d/)
})

test('the popover refuses a text with a command sign and says why; the page learns it', async ({ context, page }) => {
  const { session } = await agent('refused-pop')
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const panel = await senderPanel(page)
  // A person clicks the field first: a page field focused with no click is the page taking the keys.
  await panel.getByRole('textbox', { name: 'Text' }).click()
  await panel.getByRole('textbox', { name: 'Text' }).fill('!ls')
  await panel.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await pop.getByRole('radio', { name: /refused-pop/ }).check()
  await pop.getByRole('button', { name: 'Send to refused-pop' }).click({ timeout: 5_000 })
  await expect(pop).toContainText('Refused: the text starts with “!”')
  // The page's call ended when the person pressed Send; what came of it reaches the sender's backend.
  await expect(panel.getByLabel('Result')).toHaveText('sent')
  await expect
    .poll(async () => ((await qaSend(owner, project, ['outcomes'])).outcomes as { via: string; outcome: Outcome }[]).filter((o) => o.via === 'views.onSendOutcome').map((o) => o.outcome).at(-1))
    .toMatchObject({ outcome: 'refused', reason: 'prefix' })
  expect(pastes(session)).toEqual([])
})

for (const { agent: kind, label } of BUNDLED) {
  test(`${label}, through its bundled adapter: a text is delivered, its own sign refused, and its tools are its agent`, async () => {
    const a = await agent(`${kind} gets texts`, kind)
    const sent = await plugSend(a.t, `hello ${kind}`, 10_000)
    expect(sent.outcome).toMatchObject({ terminal: a.t, outcome: 'delivered' })
    await expect.poll(() => pastes(a.session)).toEqual([`hello ${kind}`])
    await untilStatus(owner, a.t, 'waiting')

    // The sign the adapter says its CLI reads as a command is refused, as /, ! and # are.
    const { agents } = await owner.call('agents.list', {})
    const refuses = agents.find((x) => x.id === kind)?.refuses ?? []
    for (const sign of ['/', ...refuses]) {
      const r = await plugSend(a.t, `${sign}x`, 10_000)
      const outcome = r.ok ? (r.outcome as Outcome) : { outcome: 'refused', reason: r.error?.reason }
      expect(outcome, `"${sign}x"`).toMatchObject({ outcome: 'refused', reason: 'prefix' })
    }

    // Its tool calls reach plugin commands as that terminal's agent. Claude's tools get its token; Codex's run without
    // any TOKEN variable, as Codex drops them by default.
    const who = await whoAsTool(a)
    if (kind === 'codex') expect(who.tokens).toEqual([])
    else expect(who.tokens.length, 'Claude’s tools get a token variable').toBeGreaterThan(0)
    expect(who.who.from.principal).toEqual({ kind: 'agent', terminal: a.t })
    expect(standInLog(daemon, a.session, 'hooks.log').every((l) => l.code === 0)).toBe(true)
    expect(pastes(a.session)).toEqual([`hello ${kind}`])
  })
}
