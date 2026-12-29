// The test agent adapter: starts the stand-in agent (`testkit/stand-in-agent`, the `agent` setting) in place of a
// real CLI, maps its hooks one to one (`map.ts`), keeps its latest reply, and probes `ctx.agents` through its command,
// `qa-agent <verb> [args...]`. Written only against the public plugin API.
//
// What the adapter answers can be changed per test with `qa-agent set <key> <json>` (kept in the app store):
//   standIn    {state?: string, flags?: string[]}  the stand-in's `--state` folder and extra flags
//   trusted    true | false | "hang" | "throw"     what `trusted` answers (default true)
//   detect     a Detected object                   what `detect` answers (default: installed, two models)
//   launch     "fail" | "hang"                     `launch` throws or never answers
//   resume     "fail" | "hang"                     the same for `resume`
//   homeFiles  HomeFile[]                          what `launch` and `resume` return as `homeFiles`
//   hookMs     number                              `onHook` waits this long before answering

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type {
  AdapterLaunch,
  CommandCall,
  Ctx,
  Detected,
  From,
  HookAnswer,
  HookInput,
  Json,
  LaunchInput,
  LatestReply,
  ProjectId,
  ReplyInput,
  ResumeInput,
  SendHandle,
  SendOutcome,
  TerminalId,
} from 'agentloft:plugin'
import { mapHook, opts, replyOf } from './map.ts'

type Out = Record<string, unknown>

/** What the plugin heard, newest last, for tests that check what the daemon asked. */
type Seen = { kind: string; data: unknown; from?: From | null; at: number }
const SEEN_MAX = 300
const seen: Seen[] = []
let seq = 0
function saw(kind: string, data: unknown, from?: From | null) {
  seen.push({ kind, data, from: from ?? null, at: ++seq })
  if (seen.length > SEEN_MAX) seen.shift()
}

const DEFAULT_DETECT: Detected = {
  installed: true,
  version: '1.0.0-qa',
  signedIn: true,
  models: [
    { id: 'qa-model-a', label: 'QA model A' },
    { id: 'qa-model-b', label: 'QA model B', efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
  ],
  efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }],
  modes: [{ id: 'quiet', label: 'Quiet' }],
}

/** Waits that never end on their own still end: a test's timeout is shorter than this. */
const HANG_MS = 120_000

function fail(e: unknown): Out {
  if (e instanceof AgentloftError) return { ok: false, error: { code: e.code, reason: e.reason ?? null, message: e.message } }
  const name = e instanceof Error ? e.name : 'Error'
  return { ok: false, error: { code: 'deno', reason: name, message: String(e instanceof Error ? e.message : e) } }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export default definePlugin({
  activate(ctx: Ctx) {
    const config = async <T>(key: string, fallback: T): Promise<T> => {
      const entry = await ctx.storage.app.get(`config:${key}`)
      return entry === null ? fallback : (entry.value as T)
    }

    // Every outcome this plugin heard, by send id: from the handles and from `onSendOutcome`.
    const outcomes: { via: string; outcome: SendOutcome }[] = []
    const handles = new Map<string, SendHandle>()
    ctx.agents.onSendOutcome((o) => {
      saw('sendOutcome', o)
      outcomes.push({ via: 'onSendOutcome', outcome: o })
    })
    const watched: unknown[] = []

    const verbs: Record<string, (args: string[], call: CommandCall) => Promise<Out>> = {
      async who(_a, call) {
        return { ok: true, from: call.from, plugin: ctx.plugin.id }
      },
      async seen(a) {
        return { ok: true, seen: a[0] ? seen.filter((s) => s.kind === a[0]) : seen }
      },
      async set(a) {
        const [key, value] = a
        if (!key) throw new AgentloftError('badParams', 'set <key> <json>')
        if (value === undefined) await ctx.storage.app.delete(`config:${key}`)
        else await ctx.storage.app.set(`config:${key}`, JSON.parse(value) as Json)
        return { ok: true }
      },
      async kinds() {
        return { ok: true, kinds: await ctx.agents.kinds() }
      },
      async list(a, call) {
        const project = (opts(a).project as ProjectId | undefined) ?? call.from.project
        return { ok: true, agents: await ctx.agents.list({ project }) }
      },
      async watch(a, call) {
        const project = (opts(a).project as ProjectId | undefined) ?? call.from.project
        await ctx.agents.watch((list) => watched.push(list), { project })
        return { ok: true }
      },
      async watched() {
        return { ok: true, watched }
      },
      async open(a, call) {
        const [agent = 'qa', ...rest] = a
        const o = opts(rest)
        const project = (o.project as ProjectId | undefined) ?? call.from.project
        const h = await ctx.agents.open({
          agent,
          project,
          model: o.model as string | undefined,
          effort: o.effort as string | undefined,
          place: o.place as never,
        })
        return { ok: true, terminal: h.terminal }
      },
      async send(a) {
        const [terminal, text = '', ...rest] = a
        const wait = Number(opts(rest).wait ?? 0)
        const h = await ctx.agents.send(Number(terminal) as TerminalId, text)
        handles.set(h.id, h)
        h.outcome.then((o) => outcomes.push({ via: 'handle', outcome: o }))
        if (!wait) return { ok: true, id: h.id }
        const outcome = await Promise.race([h.outcome, sleep(wait).then(() => null)])
        return { ok: true, id: h.id, outcome }
      },
      async cancel(a) {
        const h = handles.get(a[0] ?? '')
        if (!h) throw new AgentloftError('badParams', `no send ${a[0]}`)
        await h.cancel()
        return { ok: true }
      },
      async outcomes() {
        return { ok: true, outcomes }
      },
      async reply(a) {
        return { ok: true, reply: await ctx.agents.latestReply(Number(a[0]) as TerminalId) }
      },
    }

    ctx.commands.register('qa-agent', async (call: CommandCall) => {
      saw('command', { argv: call.argv }, call.from)
      const [verb = '', ...args] = call.argv
      const fn = verbs[verb]
      const out = fn
        ? await fn(args, call).catch(fail)
        : { ok: false, error: { code: 'badParams', message: `unknown verb ${verb}` } }
      return { stdout: `${JSON.stringify(out)}\n`, code: out.ok ? 0 : 1 }
    })

    // The adapter's side reads the same store; it is set up here so it shares `config`.
    adapter.config = config
    adapter.ctx = ctx
  },

  agent: {
    async detect(): Promise<Detected> {
      saw('detect', null)
      return (await adapter.config?.('detect', DEFAULT_DETECT)) ?? DEFAULT_DETECT
    },
    async launch(input: LaunchInput): Promise<AdapterLaunch> {
      saw('launch', input)
      await misbehave('launch')
      const sessionId = crypto.randomUUID()
      const argv = await standIn(input, ['--session-id', sessionId])
      if (input.model) argv.push('--model', input.model)
      if (input.effort) argv.push('--effort', input.effort)
      return { argv, sessionId, env: await env(), homeFiles: await homeFiles(), title: 'QA stand-in' }
    },
    async resume(input: ResumeInput): Promise<AdapterLaunch> {
      saw('resume', input)
      await misbehave('resume')
      const argv = await standIn(input, ['--resume', input.sessionId])
      return { argv, env: await env(), homeFiles: await homeFiles() }
    },
    async onHook(input: HookInput): Promise<HookAnswer> {
      saw('hook', input)
      const wait = (await adapter.config?.('hookMs', 0)) ?? 0
      if (wait) await sleep(wait)
      const reply = replyOf(input.event, input.payload, new Date().toISOString())
      const answer = mapHook(input.event, input.payload)
      const session = answer.sessionId ?? input.sessionId
      if (reply && session && adapter.ctx) await adapter.ctx.storage.app.set(`reply:${session}`, reply)
      return answer
    },
    async trusted(folder: string): Promise<boolean> {
      saw('trusted', folder)
      const answer = (await adapter.config?.<boolean | string>('trusted', true)) ?? true
      if (answer === 'hang') await sleep(HANG_MS)
      if (answer === 'throw') throw new AgentloftError('failed', 'trusted was told to throw')
      return answer === true
    },
    async latestReply(input: ReplyInput): Promise<LatestReply | null> {
      saw('latestReply', input)
      const entry = await adapter.ctx?.storage.app.get(`reply:${input.sessionId}`)
      return entry ? (entry.value as unknown as LatestReply) : null
    },
  },
})

/** The ctx and the store reader, once `activate` ran (the adapter's calls come after it). */
const adapter: { ctx?: Ctx; config?: <T>(key: string, fallback: T) => Promise<T> } = {}

async function misbehave(call: 'launch' | 'resume') {
  const how = await adapter.config?.<string | null>(call, null)
  if (how === 'hang') await sleep(HANG_MS)
  if (how === 'fail') throw new AgentloftError('failed', `${call} was told to fail`)
}

/** The stand-in's command line: the program from the `agent` setting, its hook, skills and home, then `extra`. */
async function standIn(input: LaunchInput, extra: string[]): Promise<string[]> {
  const ctx = adapter.ctx!
  const program = (await ctx.settings.get()).agent
  if (typeof program !== 'string' || !program) {
    throw new AgentloftError('failed', 'set the agent setting to the stand-in agent')
  }
  const cfg = (await adapter.config?.<{ state?: string; flags?: string[] }>('standIn', {})) ?? {}
  const argv = [program, '--hook', JSON.stringify(input.hook), '--home-env', 'QA_HOME', ...extra]
  if (cfg.state) argv.push('--state', cfg.state)
  if (input.skills) argv.push('--skills', input.skills)
  if (input.isolated) argv.push('--isolated')
  argv.push(...(cfg.flags ?? []))
  return argv
}

/** The agent's environment: the secret setting, when set (a test then looks for it everywhere it must not be). */
async function env(): Promise<Record<string, string> | undefined> {
  const secret = await adapter.ctx!.settings.secret('secret')
  return secret ? { TEST_AGENT_SECRET: secret } : undefined
}

async function homeFiles() {
  return (await adapter.config?.<{ name: string; text: string }[] | null>('homeFiles', null)) ?? undefined
}
