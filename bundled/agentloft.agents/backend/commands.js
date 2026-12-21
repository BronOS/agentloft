// The `agent` command's work, over a small host: what `main.ts` gives it from `ctx` (tests give a fake). Plain
// JavaScript so node runs its tests; `main.ts` is the only part that imports the SDK.

/** Opens a minute, per project. */
export const OPENS_A_MINUTE = 5
/** Agent tabs this plugin opened that are still open, per project. */
export const OPEN_AT_ONCE = 10
/** How long `send` waits for its text's outcome before it says the text is queued. */
export const SEND_WAIT_MS = 10_000
/** How long `wait` waits by default, and at most. */
export const WAIT_DEFAULT_S = 600
export const WAIT_MAX_S = 3600
/** After a turn was seen (busy, then waiting), how long `wait` gives the agent's reply to be written. */
export const REPLY_GRACE_MS = 5000

export const USAGE = [
  'aloft agent list [--json]',
  'aloft agent open <agent> [--model <id>] [--effort <id>] [--prompt <text>] [--json]',
  'aloft --stdin agent open <agent> ...     (the prompt is read from stdin)',
  'aloft agent send <tab> <text...> [--json]',
  'aloft --stdin agent send <tab>           (the text is read from stdin)',
  'aloft agent wait <tab> [--timeout <seconds>] [--json]',
].join('\n')

/** A refusal the person (or the agent that ran the command) reads: exit 1 with these words. */
export class Refusal extends Error {}

/** `--name value` options and the words left, from `argv`; `--json` alone takes no value. */
export function parse(argv, valued) {
  const words = []
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      words.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=')
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq)
      if (name === 'json') {
        if (eq >= 0) throw new Refusal('--json takes no value')
        opts.json = true
      } else if (!valued.includes(name)) throw new Refusal(`unknown option --${name}\n\n${USAGE}`)
      else if (eq >= 0) opts[name] = a.slice(eq + 1)
      else if (i + 1 < argv.length) opts[name] = argv[++i]
      else throw new Refusal(`--${name} needs a value`)
    } else words.push(a)
  }
  return { words, opts }
}

/** A tab's id as it is typed: `12` or `#12`. */
function tabOf(word) {
  const n = /^#?(\d{1,9})$/.exec(word ?? '')
  if (!n) throw new Refusal(`${word === undefined ? 'name a tab' : `not a tab id: ${word}`} (aloft agent list shows them)`)
  return Number(n[1])
}

/** Text on one line, for a list: a tab's title is not the agent's to break lines with. */
// deno-lint-ignore no-control-regex -- control characters are what it takes out
const oneLine = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}]+/gu, ' ').trim()

const say = (e) => (e && typeof e === 'object' && 'message' in e ? e.message : String(e))

/**
 * The command. `host` is `{ list(project), kinds(), open(project, agent, model, effort) -> terminal,
 * send(terminal, text) -> { id }, outcome(id, ms) -> outcome | null, latestReply(terminal), watch(project, handler) ->
 * dispose, delivered(terminal) -> ms | undefined, opened: { count(project, listed), allow(project, now),
 * record(project, terminal) }, now() }`; `call` is `{ argv, stdin, from }`. Answers `{ stdout, code }`.
 */
export async function run(host, call) {
  try {
    return await work(host, call)
  } catch (e) {
    return { stdout: `${say(e)}\n`, code: 1 }
  }
}

function work(host, { argv, stdin, from }) {
  const [sub, ...rest] = argv
  const principal = from?.principal?.kind
  // Another plugin's program, or a guest's act further up: this command is the person's and their agents' alone.
  if (from?.guest || (principal !== 'agent' && principal !== 'localShell' && principal !== 'owner')) {
    throw new Refusal('only an agent in your tabs, or you in your own shell, may run aloft agent')
  }
  const project = from.project
  if (!project) throw new Refusal('run it from a terminal in a project: agents are opened and reached in that project')
  const me = principal === 'agent' ? from.principal.terminal : undefined
  const piped = stdin ? new TextDecoder().decode(stdin) : null
  switch (sub) {
    case 'list':
      return list(host, project, me, parse(rest, []))
    case 'open':
      return open(host, project, parse(rest, ['model', 'effort', 'prompt']), piped)
    case 'send':
      return send(host, project, me, parse(rest, []), piped)
    case 'wait':
      return wait(host, project, parse(rest, ['timeout']))
    case 'help':
    case '--help':
      return { stdout: `${USAGE}\n`, code: 0 }
    case undefined:
      return { stdout: `${USAGE}\n`, code: 1 }
    default:
      throw new Refusal(`no such subcommand: ${sub}\n\n${USAGE}`)
  }
}

const out = (json, value, text, code = 0) => ({ stdout: `${json ? JSON.stringify(value) : text}\n`, code })

async function list(host, project, me, { words, opts }) {
  if (words.length) throw new Refusal(`aloft agent list takes no arguments\n\n${USAGE}`)
  const agents = await host.list(project)
  const rows = agents.map((a) => ({
    tab: a.terminal,
    agent: a.agent,
    label: a.label,
    ...(a.title ? { title: oneLine(a.title) } : {}),
    status: a.status,
    ...(a.queued ? { queued: a.queued } : {}),
    ...(a.terminal === me ? { you: true } : {}),
  }))
  if (opts.json) return out(true, rows)
  if (!rows.length) return out(false, null, 'no agent tabs in this project')
  const line = (r) =>
    [`#${r.tab}`, r.agent, r.status, r.title ? `"${r.title}"` : r.label, r.queued ? `${r.queued} queued` : '', r.you ? '(you)' : '']
      .filter(Boolean)
      .join('  ')
  return out(false, null, rows.map(line).join('\n'))
}

async function open(host, project, { words, opts }, piped) {
  const [agent, ...extra] = words
  if (!agent) throw new Refusal(`name the agent to open (aloft agent open claude)\n\n${USAGE}`)
  if (extra.length) throw new Refusal('put the prompt in --prompt "<text>", or pipe it with aloft --stdin agent open')
  if (opts.prompt !== undefined && piped !== null) throw new Refusal('give the prompt once: --prompt or stdin, not both')
  const prompt = opts.prompt ?? piped ?? undefined
  const kinds = await host.kinds()
  const kind = kinds.find((k) => k.id === agent)
  if (!kind) {
    const known = kinds.map((k) => k.id).join(', ')
    throw new Refusal(`no agent named ${agent}${known ? ` (these can be opened: ${known})` : ''}`)
  }
  if (kind.state !== 'ready') {
    throw new Refusal(`${kind.label} cannot start now (${kind.state}${kind.note ? `: ${kind.note}` : ''})`)
  }
  // The caps: agent tabs from this plugin open at once, and opens a minute.
  if (host.opened.count(project, await host.list(project)) >= OPEN_AT_ONCE) {
    throw new Refusal(`${OPEN_AT_ONCE} agent tabs opened this way are open in this project already: close one first`)
  }
  if (!host.opened.allow(project, host.now())) {
    throw new Refusal(`at most ${OPENS_A_MINUTE} agents are opened a minute this way: try again in a minute`)
  }
  const terminal = await host.open(project, agent, opts.model, opts.effort)
  await host.opened.record(project, terminal)
  const sent = prompt !== undefined && prompt.trim() !== '' ? await host.send(terminal, prompt) : undefined
  const value = { tab: terminal, ...(sent ? { send: sent.id } : {}) }
  const text = sent
    ? `opened ${kind.label} in tab #${terminal}; the prompt is typed when it is ready (aloft agent wait ${terminal} for its reply)`
    : `opened ${kind.label} in tab #${terminal}`
  return out(opts.json, value, text)
}

async function send(host, project, me, { words, opts }, piped) {
  const [tabWord, ...text] = words
  const terminal = tabOf(tabWord)
  if (text.length && piped !== null) throw new Refusal('give the text once: as words or on stdin, not both')
  const body = piped ?? text.join(' ')
  if (body.trim() === '') throw new Refusal('nothing to send')
  if (terminal === me) throw new Refusal('that is your own tab')
  const listed = await host.list(project)
  if (!listed.some((a) => a.terminal === terminal)) throw new Refusal(`no agent in tab #${terminal} of this project`)
  const sent = await host.send(terminal, body)
  const outcome = await host.outcome(sent.id, SEND_WAIT_MS)
  if (!outcome) {
    const value = { tab: terminal, send: sent.id, outcome: 'queued' }
    return out(opts.json, value, `queued: it is typed into tab #${terminal} when the agent waits for input`)
  }
  const value = { tab: terminal, send: sent.id, outcome: outcome.outcome, ...(outcome.reason ? { reason: outcome.reason } : {}) }
  if (outcome.outcome === 'delivered') return out(opts.json, value, `delivered to tab #${terminal}`)
  return out(opts.json, value, `${outcome.outcome}${outcome.reason ? ` (${outcome.reason})` : ''}`, 1)
}

/**
 * Until the agent in `terminal` has ended its turn: it waits for input with nothing queued and, when this plugin
 * delivered a text to it, a reply newer than that text or a busy status seen since. Then its latest reply. An agent
 * that needs the person (a question in its tab) answers at once, code 3; the timeout is code 2.
 */
async function wait(host, project, { words, opts }) {
  const [tabWord, ...extra] = words
  const terminal = tabOf(tabWord)
  if (extra.length) throw new Refusal(`aloft agent wait takes one tab\n\n${USAGE}`)
  const seconds = opts.timeout === undefined ? WAIT_DEFAULT_S : Number(opts.timeout)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > WAIT_MAX_S) {
    throw new Refusal(`--timeout is a number of seconds, at most ${WAIT_MAX_S}`)
  }
  let sawBusy = false
  let checking = false
  let again
  let graceUntil
  let recheck
  const grace = host.graceMs ?? REPLY_GRACE_MS
  return await new Promise((resolve) => {
    let dispose = () => {}
    let done = false
    const finish = (answer) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(recheck)
      dispose()
      resolve(answer)
    }
    const timer = setTimeout(() => {
      const value = { tab: terminal, ended: false, timeout: seconds }
      finish(out(opts.json, value, `tab #${terminal} has not finished after ${seconds} s`, 2))
    }, seconds * 1000)
    const check = async (agents) => {
      // One check at a time; the newest list that came meanwhile is checked after it.
      if (checking) return void (again = agents)
      checking = true
      try {
        const a = agents.find((x) => x.terminal === terminal)
        if (!a) return finish(out(false, null, `tab #${terminal} is closed, or no agent of this project`, 1))
        if (a.status === 'busy' || a.status === 'starting') sawBusy = true
        if (a.status === 'exited') return finish(out(false, null, `the agent in tab #${terminal} has exited`, 1))
        if (a.status === 'needsYou') {
          const value = { tab: terminal, ended: false, status: 'needsYou' }
          return finish(out(opts.json, value, `tab #${terminal} needs the person: it asks something in its tab`, 3))
        }
        if (a.status !== 'waiting' || a.queued > 0) return
        const reply = await host.latestReply(terminal)
        const since = host.delivered(terminal)
        const newer = reply && since !== undefined && Date.parse(reply.at) > since
        if (since !== undefined && !newer) {
          // Its turn has not shown yet: wait for it.
          if (!sawBusy) return
          // It has (busy, then waiting): its reply may be written a little after; give it a moment, then go without.
          graceUntil ??= Date.now() + grace
          if (Date.now() < graceUntil) {
            clearTimeout(recheck)
            recheck = setTimeout(() => void check(agents), Math.min(250, grace))
            return
          }
          const value = { tab: terminal, ended: true, reply: null }
          return finish(out(opts.json, value, `tab #${terminal} finished its turn without a new reply`))
        }
        const value = { tab: terminal, ended: true, reply: reply ? { markdown: reply.markdown, at: reply.at } : null }
        finish(out(opts.json, value, reply ? reply.markdown : `tab #${terminal} is waiting; its agent keeps no reply`))
      } catch (e) {
        finish(out(false, null, say(e), 1))
      } finally {
        checking = false
        if (again && !done) {
          const next = again
          again = undefined
          void check(next)
        }
      }
    }
    host.watch(project, (agents) => void check(agents)).then(
      (d) => (done ? d() : (dispose = d)),
      (e) => finish(out(false, null, say(e), 1)),
    )
  })
}
