// The `agent` command's work, over a small host: what `main.ts` gives it from `ctx` (tests give a fake). Plain
// JavaScript so node runs its tests; `main.ts` is the only part that imports the SDK.
//
// Every host call is made from the command's own async chain (never from a watch's callback), so it carries the
// command's cause: the daemon then narrows it to the calling agent's reach.

/** Opens a minute, per project. */
export const OPENS_A_MINUTE = 5
/** Agent tabs this plugin opened that are still open, per project. */
export const OPEN_AT_ONCE = 10
/** How deep agents open agents: one opened by a person (or not by this plugin) is 0; one at this depth opens none. */
export const MAX_DEPTH = 2
/** Sends a minute, per calling tab. */
export const SENDS_A_MINUTE = 10
/** Turns two tabs may take answering each other (each send answering the other's last), within the window. */
export const PING_PONG_ROUNDS = 20
export const PING_PONG_WINDOW_MS = 10 * 60_000
/** How long `send` waits for its text's outcome before it says the text is queued. */
export const SEND_WAIT_MS = 10_000
/** How long `wait` waits by default, and at most. */
export const WAIT_DEFAULT_S = 600
export const WAIT_MAX_S = 1800
/** After a turn was seen (busy, then waiting), how long `wait` gives the agent's reply to be written. */
export const REPLY_GRACE_MS = 5000
/** How long one `wait` call waits before it answers "still running" (a plugin command has 30 s to answer). */
export const WAIT_CALL_MS = 25_000
/** A text delivered this long ago has begun its turn: an agent at its prompt since then has ended it. */
export const TURN_START_MS = 10_000
/** How long `open` looks for its prompt's outcome: a refusal comes at once. */
export const PROMPT_CHECK_MS = 2000
/** A tab's name in the line that signs an agent's text, at most this many characters. */
export const SIGN_MAX = 64

export const USAGE = [
  'aloft agent list [--json]',
  'aloft agent open <agent> [--name <name>] [--model <id>] [--effort <id>] [--prompt <text>] [--json]',
  'aloft agent room "<title>" [--name <name>] [--json]     (makes a room for you to join as its coordinator)',
  'aloft agent open <agent> --room --name <name> ...       (the new agent is a member of your room)',
  'aloft --stdin agent open <agent> ...     (the prompt is read from stdin)',
  'aloft agent send [--json] <tab> <text...>      (options before the tab; quote the text)',
  'aloft --stdin agent send <tab>           (the text is read from stdin)',
  'aloft agent wait <tab> [--timeout <seconds>] [--json]   (exit 2: still running, run it again)',
].join('\n')

/** A refusal the person (or the agent that ran the command) reads: exit 1 with these words. */
export class Refusal extends Error {}

/** The counts kept in memory: sends a minute, the turns between two tabs, the waits running. */
export function newLimits() {
  return { sends: new Map(), pairs: new Map(), waits: new Set(), waitStarted: new Map(), opening: new Map() }
}

/**
 * `--name value` options and the words left, from `argv`; `--json` and `flags` take no value. `--` ends the options;
 * with `leading`, so does the first word (a text after it is the text, whatever it holds).
 */
export function parse(argv, valued, { leading = false, flags = [] } = {}) {
  const words = []
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--' || (leading && words.length)) {
      words.push(...argv.slice(a === '--' ? i + 1 : i))
      break
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=')
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq)
      if (name === 'json' || flags.includes(name)) {
        if (eq >= 0) throw new Refusal(`--${name} takes no value`)
        opts[name] = true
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
const missing = (terminal) => new Refusal(`no agent in tab #${terminal} of this project (aloft agent list shows them)`)

/**
 * The command. `host` is `{ list(project), kinds(), open(project, agent, { model, effort, name }) -> terminal,
 * send(terminal, text) -> { id }, outcome(id, ms) -> outcome | null, latestReply(terminal), watch(project, handler) ->
 * dispose, delivered(terminal) -> ms | undefined, opened: { count(project, listed), allow(project, now),
 * record(project, terminal, { by, depth }), of(project, terminal) -> { by, depth } | undefined }, rooms: {
 * create(project, title) -> room, invite(room, name) -> command, list(project), open(room, agent, { model, effort,
 * name }) -> terminal }, limits, now() }`;
 * `call` is `{ argv, stdin, from }`. Answers `{ stdout, code }`.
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
  const caller = { project, me, key: me === undefined ? `${principal}` : `tab:${me}` }
  switch (sub) {
    case 'list':
      return list(host, caller, parse(rest, []))
    case 'open':
      return open(host, caller, parse(rest, ['name', 'model', 'effort', 'prompt'], { flags: ['room'] }), piped)
    case 'room':
      return room(host, caller, parse(rest, ['name']))
    case 'send':
      return send(host, caller, parse(rest, [], { leading: true }), piped)
    case 'wait':
      return wait(host, caller, parse(rest, ['timeout']))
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

/**
 * The tabs the caller reaches, from the project's agents: for an agent, the tabs that are not isolated, never itself,
 * and none at all when it is isolated. The person in their own shell reaches every one.
 */
function reachable(caller, agents) {
  if (caller.me === undefined) return agents
  const self = agents.find((a) => a.terminal === caller.me)
  // Not listed (it closed, or the daemon does not see it as this project's agent), or isolated: it reaches nothing.
  if (!self || self.isolated) return []
  return agents.filter((a) => a.terminal !== caller.me && !a.isolated)
}

/** An agent that drives others (open, send, wait) is one of this project's agents and not isolated: its own entry. */
async function mayDrive(host, caller) {
  if (caller.me === undefined) return undefined
  const self = (await host.list(caller.project)).find((a) => a.terminal === caller.me)
  if (!self) throw new Refusal('your tab is not an agent tab of this project')
  if (self.isolated) throw new Refusal('an isolated agent cannot start or drive other agents')
  return self
}

async function list(host, caller, { words, opts }) {
  if (words.length) throw new Refusal(`aloft agent list takes no arguments\n\n${USAGE}`)
  const agents = await host.list(caller.project)
  const self = agents.filter((a) => a.terminal === caller.me)
  const rows = [...self, ...reachable(caller, agents)]
    .sort((a, b) => agents.indexOf(a) - agents.indexOf(b))
    .map((a) => ({
      tab: a.terminal,
      agent: a.agent,
      label: a.label,
      ...(a.name ? { name: oneLine(a.name) } : {}),
      ...(a.title ? { title: oneLine(a.title) } : {}),
      status: a.status,
      ...(a.queued ? { queued: a.queued } : {}),
      ...(a.terminal === caller.me ? { you: true } : {}),
    }))
  if (opts.json) return out(true, rows)
  if (!rows.length) return out(false, null, 'no agent tabs in this project')
  const line = (r) =>
    [`#${r.tab}`, r.agent, r.status, named(r), r.queued ? `${r.queued} queued` : '', r.you ? '(you)' : '']
      .filter(Boolean)
      .join('  ')
  return out(false, null, rows.map(line).join('\n'))
}

/** A list row's name as the window shows it (see `tabName`), quoted when the person or its opener gave it. */
const named = (r) => (r.title ?? r.name) ? `"${r.title ?? r.name}"` : r.label

/** A tab's name as the person's window shows it: their title, else its opener's name, else the agent's label. */
const tabName = (a) => Array.from(oneLine(a.title ?? a.name ?? a.label)).slice(0, SIGN_MAX).join('')

/**
 * What an agent's text says first: which tab sent it, by the name the person sees, so neither the agent nor the person
 * takes it for the person's. The person's own text goes as it is.
 */
const signed = (self, text) => (self === undefined ? text : `From the agent in tab "${tabName(self)}":\n${text}`)

/** The name of the agent that makes a room, unless it gives one. */
const LEAD = 'lead'

/** Makes a room; the caller joins it itself, as its coordinator, with the command this prints. */
async function room(host, caller, { words, opts }) {
  const title = words.join(' ')
  if (title.trim() === '') throw new Refusal(`give the room a title: aloft agent room "<title>"\n\n${USAGE}`)
  if (caller.me === undefined) throw new Refusal('an agent makes a room and coordinates it: ask one of yours to')
  await mayDrive(host, caller)
  const inOne = (await host.rooms.list(caller.project)).find((r) => !r.ended && r.members.some((m) => m.terminal === caller.me))
  if (inOne) throw new Refusal(`you are in the room "${oneLine(inOne.title)}" already: aloft room leave first`)
  const id = await host.rooms.create(caller.project, title)
  let command
  try {
    command = await host.rooms.invite(id, opts.name ?? LEAD)
  } catch (e) {
    // A name the room refuses: no empty room is left behind.
    await host.rooms.drop(id)
    throw e
  }
  return out(opts.json, { room: id, join: command }, `made the room "${oneLine(title)}"; join it now as its coordinator:\n${command}`)
}

/** The room an agent opens others into: the one it coordinates. */
async function coordinated(host, caller) {
  const mine = (await host.rooms.list(caller.project)).find((r) => !r.ended && r.members.some((m) => m.terminal === caller.me && m.coordinator))
  if (!mine) throw new Refusal('--room is for the coordinator of a room made with aloft agent room "<title>", once it has joined')
  return mine
}

async function open(host, caller, { words, opts }, piped) {
  const { project } = caller
  const [agent, ...extra] = words
  if (!agent) throw new Refusal(`name the agent to open (aloft agent open claude)\n\n${USAGE}`)
  if (extra.length) throw new Refusal('put the prompt in --prompt "<text>", or pipe it with aloft --stdin agent open')
  if (opts.prompt !== undefined && piped !== null) throw new Refusal('give the prompt once: --prompt or stdin, not both')
  const prompt = opts.prompt ?? piped ?? undefined
  const self = await mayDrive(host, caller)
  if (opts.room && opts.name === undefined) throw new Refusal('--room needs --name <name>: its name in the room')
  const into = opts.room ? await coordinated(host, caller) : undefined
  const depth = caller.me === undefined ? 0 : (host.opened.of(project, caller.me)?.depth ?? 0)
  if (depth >= MAX_DEPTH) {
    throw new Refusal(`an agent opened by an agent opened by an agent opens no more agents (at most ${MAX_DEPTH} levels)`)
  }
  const kinds = await host.kinds()
  const kind = kinds.find((k) => k.id === agent)
  if (!kind) {
    const known = kinds.map((k) => k.id).join(', ')
    throw new Refusal(`no agent named ${agent}${known ? ` (these can be opened: ${known})` : ''}`)
  }
  if (kind.state !== 'ready') {
    throw new Refusal(`${kind.label} cannot start now (${kind.state}${kind.note ? `: ${kind.note}` : ''})`)
  }
  // The caps: agent tabs from this plugin open at once (those on their way counted), and opens a minute.
  const listed = await host.list(project)
  if (host.opened.count(project, listed) + (host.limits.opening.get(project) ?? 0) >= OPEN_AT_ONCE) {
    throw new Refusal(`${OPEN_AT_ONCE} agent tabs opened this way are open in this project already: close one first`)
  }
  if (!host.opened.allow(project, host.now())) {
    throw new Refusal(`at most ${OPENS_A_MINUTE} agents are opened a minute this way: try again in a minute`)
  }
  host.limits.opening.set(project, (host.limits.opening.get(project) ?? 0) + 1)
  let terminal
  try {
    const how = { model: opts.model, effort: opts.effort, name: opts.name }
    terminal = into ? await host.rooms.open(into.id, agent, how) : await host.open(project, agent, how)
    // A tab the person opens is level 0, as one from the + menu; an agent's is one deeper than its opener.
    await host.opened.record(project, terminal, { by: caller.me ?? null, depth: caller.me === undefined ? 0 : depth + 1 })
  } finally {
    host.limits.opening.set(project, (host.limits.opening.get(project) ?? 1) - 1)
  }
  const told = into ? `You are "${opts.name}" in the room "${oneLine(into.title)}" (aloft room shows it).\n${prompt}` : prompt
  const sent = prompt !== undefined && prompt.trim() !== '' ? await host.send(terminal, signed(self, told)) : undefined
  // A prompt the gate refuses is refused at once: say so, as nothing will be typed.
  const outcome = sent ? await host.outcome(sent.id, PROMPT_CHECK_MS) : null
  if (outcome && outcome.outcome !== 'delivered') {
    const why = `${outcome.outcome}${outcome.reason ? ` (${outcome.reason})` : ''}`
    const value = { tab: terminal, send: sent.id, outcome: outcome.outcome, ...(outcome.reason ? { reason: outcome.reason } : {}) }
    return out(opts.json, value, `opened ${kind.label} in tab #${terminal}, but its prompt was ${why}: nothing was typed`, 1)
  }
  const value = { tab: terminal, ...(sent ? { send: sent.id } : {}) }
  const text = sent
    ? `opened ${kind.label} in tab #${terminal}; the prompt is typed when it is ready (aloft agent wait ${terminal} for its reply)`
    : `opened ${kind.label} in tab #${terminal}`
  return out(opts.json, value, text)
}

/** Counts a send from `from` to `to` against the caps, or refuses it. */
function countSend(limits, now, from, to) {
  const recent = (limits.sends.get(from) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= SENDS_A_MINUTE) {
    throw new Refusal(`at most ${SENDS_A_MINUTE} texts are sent a minute from one tab: try again in a minute`)
  }
  // Two tabs answering each other: each send that answers the other's last is one more round.
  const pair = [from, to].sort().join('|')
  const was = limits.pairs.get(pair)
  const fresh = !was || now - was.at > PING_PONG_WINDOW_MS
  const rounds = fresh ? 0 : was.last !== from ? was.rounds + 1 : was.rounds
  if (rounds > PING_PONG_ROUNDS) {
    throw new Refusal(`these two tabs have answered each other ${PING_PONG_ROUNDS} times in 10 minutes: ask the person before going on`)
  }
  recent.push(now)
  limits.sends.set(from, recent)
  limits.pairs.set(pair, { last: from, rounds, at: now })
}

async function send(host, caller, { words, opts }, piped) {
  const [tabWord, ...text] = words
  const terminal = tabOf(tabWord)
  if (text.length && piped !== null) throw new Refusal('give the text once: as words or on stdin, not both')
  const body = piped ?? text.join(' ')
  if (body.trim() === '') throw new Refusal('nothing to send')
  if (terminal === caller.me) throw new Refusal('that is your own tab')
  const self = await mayDrive(host, caller)
  const agents = await host.list(caller.project)
  if (!reachable(caller, agents).some((a) => a.terminal === terminal)) throw missing(terminal)
  countSend(host.limits, host.now(), caller.key, `tab:${terminal}`)
  const sent = await host.send(terminal, signed(self, body))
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
 * delivered a text to it, a reply newer than that text, or a turn seen since (busy seen, or the text delivered long
 * enough ago that its turn has begun). Then its latest reply. A plugin command has 30 s to answer, so one call waits
 * at most `WAIT_CALL_MS` and answers code 2, "still running", for the caller to run it again; the `--timeout` counts
 * across those calls, and past it the answer is code 4. An agent that needs the person (a question in its tab)
 * answers at once, code 3. One call at a time per caller: a call ends within its own budget, an abandoned one too.
 */
async function wait(host, caller, { words, opts }) {
  const [tabWord, ...extra] = words
  const terminal = tabOf(tabWord)
  if (extra.length) throw new Refusal(`aloft agent wait takes one tab\n\n${USAGE}`)
  const seconds = opts.timeout === undefined ? WAIT_DEFAULT_S : Number(opts.timeout)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > WAIT_MAX_S) {
    throw new Refusal(`--timeout is a number of seconds, at most ${WAIT_MAX_S}`)
  }
  if (terminal === caller.me) throw new Refusal('that is your own tab')
  await mayDrive(host, caller)
  if (host.limits.waits.has(caller.key)) throw new Refusal('one wait at a time: the other one is still waiting')
  // The overall wait for this tab, across calls: kept until an answer that ends it, or forgotten once long past.
  const key = `${caller.key}>${terminal}`
  const now = Date.now()
  let started = host.limits.waitStarted.get(key)
  if (started === undefined || now - started > (seconds + 60) * 1000) started = now
  host.limits.waitStarted.set(key, started)
  host.limits.waits.add(caller.key)
  try {
    const r = await waiting(host, caller, terminal, { started, seconds, json: opts.json })
    if (r.code !== 2) host.limits.waitStarted.delete(key)
    return r
  } finally {
    host.limits.waits.delete(caller.key)
  }
}

async function waiting(host, caller, terminal, { started, seconds, json }) {
  // The watch's callback only hands lists over; every host call is made here, in the command's own chain.
  let latest
  let wake = () => {}
  const changed = () => new Promise((r) => (wake = r))
  let next = changed()
  // Each list is looked at as it comes (two may come before the loop runs again): only to note a turn begun.
  let sawBusy = false
  const dispose = await host.watch(caller.project, (agents) => {
    latest = agents
    const a = agents.find((x) => x.terminal === terminal)
    if (a && (a.status === 'busy' || a.status === 'starting')) sawBusy = true
    wake()
  })
  const overall = started + seconds * 1000
  const deadline = Math.min(overall, Date.now() + (host.waitCallMs ?? WAIT_CALL_MS))
  const grace = host.graceMs ?? REPLY_GRACE_MS
  let graceUntil
  try {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) {
        if (deadline < overall) {
          const value = { tab: terminal, ended: false, again: true }
          return out(json, value, `tab #${terminal} is still running: run aloft agent wait ${terminal} again`, 2)
        }
        const value = { tab: terminal, ended: false, timeout: seconds }
        return out(json, value, `tab #${terminal} has not finished after ${seconds} s: stop waiting for it`, 4)
      }
      // A new list, the deadline, or (while a seen turn's reply is awaited) a short recheck.
      const pause = graceUntil !== undefined ? Math.min(left, 250) : left
      let timer
      await Promise.race([next, new Promise((r) => (timer = setTimeout(r, pause)))])
      clearTimeout(timer)
      next = changed()
      if (!latest) continue
      const a = reachable(caller, latest).find((x) => x.terminal === terminal)
      if (!a) return out(false, null, missing(terminal).message, 1)
      if (a.status === 'exited') return out(false, null, `the agent in tab #${terminal} has exited`, 1)
      if (a.status === 'needsYou') {
        const value = { tab: terminal, ended: false, status: 'needsYou' }
        return out(json, value, `tab #${terminal} needs the person: it asks something in its tab`, 3)
      }
      if (a.status !== 'waiting' || a.queued > 0) continue
      const reply = await host.latestReply(terminal)
      const since = host.delivered(terminal)
      const newer = reply && since !== undefined && Date.parse(reply.at) > since
      if (since !== undefined && !newer) {
        // Its turn has not shown yet: wait for it. One delivered a while ago has begun (and, at its prompt, ended),
        // seen or not (an interrupted turn writes no reply).
        if (!sawBusy && Date.now() - since < (host.turnStartMs ?? TURN_START_MS)) continue
        // Its reply may be written a little after; give it a moment, then go without.
        graceUntil ??= Date.now() + grace
        if (Date.now() < graceUntil) continue
        return out(json, { tab: terminal, ended: true, reply: null }, `tab #${terminal} finished its turn without a new reply`)
      }
      const value = { tab: terminal, ended: true, reply: reply ? { markdown: reply.markdown, at: reply.at } : null }
      return out(json, value, reply ? reply.markdown : `tab #${terminal} is waiting; its agent keeps no reply`)
    }
  } finally {
    dispose()
  }
}
