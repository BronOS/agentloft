// The test runtime plugin: a probe into its own host, written only against the public plugin API.
//
// Tests reach the host through its command, `probe <verb> [args...]`, run over `command.run` (or `aloft probe`), and
// read one JSON object on stdout: `{ ok: true, ... }` or `{ ok: false, error: { code, reason?, message } }`. The exit
// code is 0 for ok and 1 otherwise, so a shell can tell them apart without parsing.
//
// The host starts with an empty environment and no grant to the project, so every verb that touches the world either
// goes through `ctx` (and the daemon decides) or calls Deno directly to show what the sandbox refuses. Child output is
// never written to the log: a child that printed its environment would hand its token to the log.

import { AgentloftError, definePlugin } from 'agentloft:plugin'
import type {
  ActionTarget,
  BlobRef,
  Child,
  ClientId,
  CommandCall,
  Ctx,
  From,
  Json,
  KillSignal,
  NoticeLevel,
  PluginId,
  ProjectId,
  Registration,
  StopReason,
  ViewHandle,
  ViewHost,
  ViewInstance,
  ViewOpenOptions,
} from 'agentloft:plugin'

/** What the plugin heard, newest last: every handler call with its `From`, for tests that check attestation. */
type Seen = { kind: string; from: From | null; data: unknown; at: number }
const SEEN_MAX = 200
const seen: Seen[] = []
let seq = 0
function saw(kind: string, from: From | null, data: unknown) {
  seen.push({ kind, from, data, at: ++seq })
  if (seen.length > SEEN_MAX) seen.shift()
}

type Out = Record<string, unknown>
type Verb = (args: string[], call: CommandCall) => Promise<Out>

// Files the stop hook writes into the data folder (`mark-on-stop`), and that folder: module state, because deactivate
// runs outside activate's scope.
const marks: string[] = []
let dataFolder = '.'

const enc = new TextEncoder()
const dec = new TextDecoder()

function fail(e: unknown): Out {
  if (e instanceof AgentloftError) {
    return { ok: false, error: { code: e.code, reason: e.reason ?? null, message: e.message } }
  }
  // A Deno permission error is the sandbox answering, not the daemon: say which.
  const name = e instanceof Error ? e.name : 'Error'
  return { ok: false, error: { code: 'deno', reason: name, message: String(e instanceof Error ? e.message : e) } }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** What the probe says is plain data it built itself: JSON by construction. */
function json(x: unknown): Json {
  return x as Json
}

/** A view handle as data: its methods and its `closed` promise stay behind. */
function viewData(h: ViewHandle): Out {
  return { placement: h.placement, view: h.view, host: h.host, project: h.project, key: h.key ?? null }
}

/** `key=value` arguments after the positional ones, as an object (values parsed as JSON when they parse). */
function opts(args: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  for (const a of args) {
    const i = a.indexOf('=')
    if (i <= 0) continue
    const v = a.slice(i + 1)
    try {
      o[a.slice(0, i)] = JSON.parse(v)
    } catch {
      o[a.slice(0, i)] = v
    }
  }
  return o
}

const MAIL = [
  'Hello,',
  'The deploy of the shop is off until Monday. Can you look at the retry of the payments before that?',
  'Напишите, пожалуйста, когда посмотрите.',
  'Anna',
].join('\n\n')

export default definePlugin({
  activate(ctx: Ctx) {
    dataFolder = ctx.plugin.dataDir
    // `test.hidden` is a byte-for-byte copy of this package with its own manifest; command names are unique, so its
    // command takes another name.
    const COMMAND = ctx.plugin.id === 'test.hidden' ? 'probe-hidden' : 'probe'
    const holds = new Map<string, Registration>()
    const children = new Map<string, Child>()
    // Open view handles by the key the test gave them.
    const handles = new Map<string, ViewHandle>()
    // Connected page instances, newest last, so `post` can reach one.
    const instances = new Map<string, ViewInstance>()
    const project: ProjectId | undefined = ctx.project?.id

    /** One call of test-echo: `to` a provider by name, `hand` the person's click on, in `timeoutMs` at most. */
    type How = { readonly to?: Json; readonly hand?: Json; readonly timeoutMs?: Json }
    async function echoOnce(method: string, args: Json, { to, hand, timeoutMs }: How): Promise<Out> {
      try {
        const echo = ctx.services.use('test-echo', { project, to: to as PluginId | undefined })
        const options = { hand: hand as boolean | undefined, timeoutMs: timeoutMs as number | undefined }
        return { ok: true, result: await echo[method](args, options) }
      } catch (e) {
        return fail(e)
      }
    }

    // ── Views: everything a page says comes back to it with what the backend saw ──
    ctx.views
      .watch('panel', (list) => {
        saw('views.watch', null, list.map((i) => ({ instance: i.instance, shown: i.shown, from: i.from })))
      })
      .catch((e) => saw('views.watch', null, fail(e)))
    // A made-up mail, for the person's notes on a page: what `item` set for its key, else the one below.
    const items = new Map<string, { text?: string; waitMs?: number; fail?: boolean }>()
    const itemText = (key: string) => items.get(key)?.text ?? `${MAIL}\n\nThis is ${key}.`
    ctx.views.onMessage('item', (message: Json) => json({ text: itemText(String((message as { key?: Json } | null)?.key)) }))
    ctx.views.onItemText('item', async ({ key, placement, from }) => {
      saw('itemText', from, { key, placement })
      const { waitMs = 0, fail = false } = items.get(key) ?? {}
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
      if (fail) throw new AgentloftError('failed', 'this mail cannot be read')
      return itemText(key)
    })
    // Never asked for: a view with notes has no send of its own.
    ctx.views.onSendText('item', () => (saw('sendText', null, {}), 'not this'))
    ctx.views.onSendOutcome('item', (o) => saw('sendOutcome', null, o))
    // A file's page: it says what it was given, and hears it back.
    ctx.views.onMessage('opened', (message: Json, instance: ViewInstance) => {
      saw('view.message', instance.from, message)
      return json({ heard: message })
    })
    ctx.views.onMessage('panel', async (message: Json, instance: ViewInstance) => {
      saw('view.message', instance.from, message)
      instances.set(String(instance.instance), instance)
      if (!message || typeof message !== 'object' || Array.isArray(message)) return
      const msg = message as { readonly [key: string]: Json | undefined }
      switch (msg.t) {
        case 'hello': {
          const settings = await ctx.settings.get({ project }).catch(fail)
          await instance.post(json({ t: 'hello', from: instance.from, settings, plugin: ctx.plugin.id }))
          return
        }
        case 'ping':
          await instance.post(json({ t: 'pong', n: msg.n ?? 0, from: instance.from }))
          return
        case 'blob': {
          // A blob of `size` bytes with a known pattern, so the page can check it arrived whole.
          const size = Number(msg.size) || 0
          const bytes = new Uint8Array(size)
          for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff
          try {
            const ref = await ctx.blobs.put(bytes, { type: 'application/octet-stream' })
            await instance.post(json({ t: 'blob', ref, sha256: await sha256(bytes) }))
          } catch (e) {
            await instance.post(json({ t: 'blob', error: fail(e) }))
          }
          return
        }
        case 'service': {
          // One call of test-echo for what the person did in the page: { method, args?, to?, hand?, timeoutMs? }. The
          // answer goes back to that request, so each press hears its own.
          const { method, args, ...how } = msg
          return json(await echoOnce(String(method), args ?? {}, how))
        }
        case 'item':
          // The made-up mail of that key over the window, as a click in the page asks for it.
          await ctx.views.open({ view: 'item', host: 'overlay', key: String(msg.key), title: String(msg.key), params: { key: String(msg.key) }, focus: 'take' })
          return
        case 'link':
          // The page's own openUrl is the gesture path; this is the backend's, for the cause's client.
          try {
            await new Promise((r) => setTimeout(r, Number(msg.ms ?? 0)))
            await ctx.links.open(String(msg.url), { client: instance.from.client })
            await instance.post({ t: 'link', ok: true })
          } catch (e) {
            await instance.post(json({ t: 'link', ...fail(e) }))
          }
          return
        case 'blob-in': {
          // A blob the page put: read it back and say what arrived.
          try {
            const bytes = await ctx.blobs.get(msg.ref as unknown as BlobRef)
            await instance.post({ t: 'blob-in', size: bytes.length, sha256: await sha256(bytes) })
          } catch (e) {
            await instance.post(json({ t: 'blob-in', ...fail(e) }))
          }
          return
        }
      }
    })

    /** Posts to every page that has talked to this backend (or one), dropping those gone: a page of a closed view or
     * an earlier load must not stop the rest. Answers how many it reached. */
    async function postAll(msg: Json, only?: string): Promise<number> {
      let n = 0
      for (const [id, i] of instances) {
        if (only !== undefined && only !== id) continue
        try {
          await i.post(msg)
          n++
        } catch {
          instances.delete(id)
        }
      }
      return n
    }

    // ── Actions: each press is recorded with its target and `From`, and counted per action ──
    const presses = new Map<string, number>()
    /** What the next press of an action opens, and after how long, for the client it was pressed in. */
    const opens = new Map<string, { url: string; ms: number }>()
    for (const id of ['ping', 'hover', 'file-tool', 'open-panel', 'tab-menu', 'switch']) {
      ctx.actions.on(id, async (target: ActionTarget, from: From) => {
        saw(`action:${id}`, from, target)
        presses.set(id, (presses.get(id) ?? 0) + 1)
        const link = opens.get(id)
        if (link) {
          opens.delete(id)
          await new Promise((r) => setTimeout(r, link.ms))
          return void (await ctx.links.open(link.url, from.client === undefined ? {} : { client: from.client }))
        }
        if (id === 'open-panel') {
          await ctx.views.open({ view: 'panel', host: 'overlay', key: 'palette', focus: 'take' })
        }
        if (id === 'ping') {
          // The button shows its count: the test sees the press reached the backend and came back.
          await ctx.actions.update('ping', { target, label: `Ping (${presses.get(id)})` })
          await postAll({ t: 'pressed', action: id, n: presses.get(id) ?? 0 })
        }
      })
    }

    // ── The command: the tests' way in ──
    const verbs: Record<string, Verb> = {
      async who(_a, call) {
        return { ok: true, from: call.from, cwd: call.cwd, plugin: ctx.plugin, project: ctx.project ?? null }
      },
      async seen(a) {
        const kind = a[0]
        return { ok: true, seen: kind ? seen.filter((s) => s.kind === kind || s.kind.startsWith(`${kind}:`)) : seen }
      },
      async env() {
        // Expected to be refused: the host has no --allow-env.
        try {
          return { ok: true, env: Deno.env.toObject() }
        } catch (e) {
          return fail(e)
        }
      },
      async read(a) {
        try {
          const r = await ctx.files.read(a[0])
          return { ok: true, revision: r.revision, size: r.bytes.length, text: dec.decode(r.bytes) }
        } catch (e) {
          return fail(e)
        }
      },
      async 'read-setting'(a) {
        try {
          const r = await ctx.files.read(a[1], { root: { setting: a[0] } })
          return { ok: true, size: r.bytes.length, text: dec.decode(r.bytes) }
        } catch (e) {
          return fail(e)
        }
      },
      async write(a) {
        try {
          const r = await ctx.files.write(a[0], enc.encode(a[1] ?? ''))
          return { ok: true, revision: r.revision }
        } catch (e) {
          return fail(e)
        }
      },
      async 'write-setting'(a) {
        try {
          const r = await ctx.files.write(a[1], enc.encode(a[2] ?? ''), { root: { setting: a[0] } })
          return { ok: true, revision: r.revision }
        } catch (e) {
          return fail(e)
        }
      },
      async 'deno-read'(a) {
        try {
          return { ok: true, text: await Deno.readTextFile(a[0]) }
        } catch (e) {
          return fail(e)
        }
      },
      async 'deno-write'(a) {
        try {
          await Deno.writeTextFile(a[0], a[1] ?? 'probe')
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async import(a) {
        // A specifier only known at run time: read-checked and fenced by the import map.
        try {
          const m = await import(a[0], a[1] ? { with: { type: a[1] } } : undefined)
          return { ok: true, value: String(m.default ?? Object.keys(m)) }
        } catch (e) {
          return fail(e)
        }
      },
      async 'import-literal'(a) {
        // Literal imports of files outside the package live in their own modules, loaded here by a computed name, so a
        // refusal when their graph loads cannot stop the whole host.
        const name = ['etc-hosts', 'outside-json', 'remote', 'npm'].includes(a[0]) ? a[0] : ''
        if (!name) return { ok: false, error: { code: 'badParams', message: `no literal probe ${a[0]}` } }
        try {
          const m = await import(`./probes/${name}.ts`)
          return { ok: true, value: String(await m.default()) }
        } catch (e) {
          return fail(e)
        }
      },
      async connect(a) {
        const [hostname, port] = a[0].split(/:(?=\d+$)/)
        try {
          const conn = await Deno.connect({ hostname, port: Number(port) })
          conn.close()
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async 'deno-fetch'(a) {
        try {
          const r = await fetch(a[0])
          await r.body?.cancel()
          return { ok: true, status: r.status }
        } catch (e) {
          return fail(e)
        }
      },
      async fetch(a) {
        try {
          const r = await ctx.net.fetchPublic(a[0])
          return { ok: true, status: r.status, type: r.type ?? null, text: dec.decode(r.bytes) }
        } catch (e) {
          return fail(e)
        }
      },
      async exec(a) {
        try {
          const r = await ctx.processes.exec(a, { cwd: { root: 'project', path: '.' }, maxOutputBytes: 65536 })
          return { ok: true, code: r.code, stdout: dec.decode(r.stdout), stderr: dec.decode(r.stderr), truncated: r.truncated }
        } catch (e) {
          return fail(e)
        }
      },
      async spawn(a) {
        // A long-lived child: `git cat-file --batch` waits on its stdin until it closes.
        try {
          const child = await ctx.processes.spawn(a, { stdin: 'pipe' })
          const id = `c${children.size + 1}`
          children.set(id, child)
          child.status.then((s) => saw('child.status', null, { id, status: s }))
          return { ok: true, child: id }
        } catch (e) {
          return fail(e)
        }
      },
      async kill(a) {
        const child = children.get(a[0])
        if (!child) return { ok: false, error: { code: 'badParams', message: `no child ${a[0]}` } }
        try {
          await child.kill((a[1] ?? 'TERM') as KillSignal)
        } catch (e) {
          return fail(e)
        }
        return { ok: true, status: await child.status }
      },
      async which(a) {
        try {
          return { ok: true, path: await ctx.processes.which(a[0]) }
        } catch (e) {
          return fail(e)
        }
      },
      async storage(a) {
        const [op, scope, key, value] = a
        const store = scope === 'app' ? ctx.storage.app : ctx.storage.project()
        try {
          if (op === 'get') return { ok: true, ...(await store.get(key)) }
          if (op === 'set') return { ok: true, ...(await store.set(key, JSON.parse(value ?? 'null'))) }
          if (op === 'delete') {
            await store.delete(key)
            return { ok: true }
          }
          if (op === 'list') return { ok: true, ...(await store.list({ prefix: key })) }
        } catch (e) {
          return fail(e)
        }
        return { ok: false, error: { code: 'badParams', message: `storage ${op}?` } }
      },
      async 'local-storage'(a) {
        // Deno's own Web Storage, beside the SDK's: what a plugin keeps there is its data too.
        const [op, value] = a
        try {
          if (op === 'set') localStorage.setItem('probe', value ?? '')
          return { ok: true, value: localStorage.getItem('probe') }
        } catch (e) {
          return { ok: false, error: { code: 'failed', message: String(e) } }
        }
      },
      async secret(a) {
        const [op, key, value] = a
        try {
          if (op === 'get') return { ok: true, value: (await ctx.secrets.get(key, { project })) ?? null }
          if (op === 'set') {
            await ctx.secrets.set(key, value ?? '', { project })
            return { ok: true }
          }
          if (op === 'delete') {
            await ctx.secrets.delete(key, { project })
            return { ok: true }
          }
        } catch (e) {
          return fail(e)
        }
        return { ok: false, error: { code: 'badParams', message: `secret ${op}?` } }
      },
      async setting(a) {
        try {
          if (a[0] === 'token') return { ok: true, set: (await ctx.settings.secret('token', { project })) != null }
          const values = await ctx.settings.get({ project })
          return { ok: true, value: a[0] ? (values[a[0]] ?? null) : values }
        } catch (e) {
          return fail(e)
        }
      },
      async service(a) {
        // service [method] [json] [to=<plugin>] [hand=true]. `echo` answers its args and the caller the provider saw.
        const args = a[1]?.startsWith('{') ? JSON.parse(a[1]) : {}
        return await echoOnce(a[0] ?? 'echo', args, opts(a.slice(1)) as How)
      },
      async 'service-available'() {
        try {
          return { ok: true, available: await ctx.services.available('test-echo', { project }) }
        } catch (e) {
          return fail(e)
        }
      },
      async 'open-view'(a) {
        // open-view <host> [key] [title=...] [params={...}] [focus=take|mark|none] [overlay={"type":...,"data":...}]
        const [host, key] = a
        const o = opts(a.slice(2))
        try {
          // The test's own words for the options: the daemon is what checks them.
          const options = { view: 'panel', host: host as ViewHost, ...(key ? { key } : {}), ...o } as ViewOpenOptions
          const h = await ctx.views.open(options)
          handles.set(key || `${host}-${handles.size + 1}`, h)
          h.closed.then((c) => saw('view.closed', null, { key, closed: c }))
          return { ok: true, placement: h.placement }
        } catch (e) {
          return fail(e)
        }
      },
      // item <key> {"text"?, "waitMs"?, "fail"?}: what the made-up mail of that key is, and how it is given.
      async item(a) {
        items.set(a[0], JSON.parse(a[1] ?? '{}'))
        return { ok: true }
      },
      async 'close-view'(a) {
        const h = handles.get(a[0])
        if (!h) return { ok: false, error: { code: 'badParams', message: `no view ${a[0]}` } }
        try {
          await h.close()
          return { ok: true, closed: await h.closed }
        } catch (e) {
          return fail(e)
        }
      },
      async 'list-views'() {
        // The placements the daemon holds for this backend: a backend that restarted finds its views here.
        try {
          return { ok: true, views: (await ctx.views.list()).map(viewData) }
        } catch (e) {
          return fail(e)
        }
      },
      async 'set-view'(a) {
        const h = handles.get(a[0])
        if (!h) return { ok: false, error: { code: 'badParams', message: `no view ${a[0]}` } }
        const o = opts(a.slice(1))
        try {
          if ('title' in o) await h.setTitle(String(o.title))
          if ('badge' in o) await h.setBadge(o.badge as number | string | null)
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async post(a) {
        // post <json>: to every connected instance (`instance=<id>` for one).
        const o = opts(a.slice(1))
        const msg: Json = JSON.parse(a[0] ?? '{}')
        return { ok: true, posted: await postAll(msg, o.instance === undefined ? undefined : String(o.instance)) }
      },
      async action(a) {
        // action <id> <state json>: e.g. action ping {"disabled":true}
        try {
          await ctx.actions.update(a[0], JSON.parse(a[1] ?? '{}'))
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async 'press-opens'(a) {
        opens.set(a[0], { url: a[1], ms: Number(a[2] ?? 0) })
        return { ok: true }
      },
      async presses() {
        return { ok: true, presses: Object.fromEntries(presses) }
      },
      async notify(a) {
        try {
          await ctx.notify(a[0] ?? 'probe', { level: (a[1] ?? 'info') as NoticeLevel })
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async link(a, call) {
        try {
          const client = (opts(a.slice(1)).client as ClientId | undefined) ?? call.from.client
          await ctx.links.open(a[0], client === undefined ? {} : { client })
          return { ok: true }
        } catch (e) {
          return fail(e)
        }
      },
      async terminal(a) {
        try {
          const t = await ctx.terminals.open({ launch: { argv: a }, title: 'probe terminal' })
          return { ok: true, terminal: t.terminal }
        } catch (e) {
          return fail(e)
        }
      },
      async projects() {
        try {
          return { ok: true, projects: await ctx.projects.list() }
        } catch (e) {
          return fail(e)
        }
      },
      async hold(a) {
        try {
          const id = `h${holds.size + 1}`
          holds.set(id, await ctx.lifecycle.hold(a[0] ?? 'a test'))
          return { ok: true, hold: id }
        } catch (e) {
          return fail(e)
        }
      },
      async release(a) {
        const h = holds.get(a[0])
        if (!h) return { ok: false, error: { code: 'badParams', message: `no hold ${a[0]}` } }
        h.dispose()
        holds.delete(a[0])
        return { ok: true }
      },
      async 'mark-on-stop'(a) {
        // deactivate writes this file into the data folder (the one place Deno may write itself).
        marks.push(a[0] ?? 'stopped')
        return { ok: true, dataDir: ctx.plugin.dataDir }
      },
      async crash() {
        // Answer first, then die: the test reads the answer and watches the host go.
        setTimeout(() => Deno.exit(70), 50)
        return { ok: true }
      },
      async hang() {
        setTimeout(() => {
          // Never yields again: the link falls silent.
          for (;;) {
            /* spin */
          }
        }, 50)
        return { ok: true }
      },
      async stdin(_a, call) {
        const bytes = call.stdin ?? new Uint8Array()
        return { ok: true, size: bytes.length, sha256: await sha256(bytes) }
      },
      async sleep(a, call) {
        // Waits until aborted or `ms` pass: for abort and command-cap checks. Not a test clock: tests wait on state.
        const ms = Number(a[0]) || 60_000
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms)
          call.signal.addEventListener('abort', () => {
            clearTimeout(t)
            saw('command.abort', call.from, null)
            resolve()
          })
        })
        return { ok: true, aborted: call.signal.aborted }
      },
      async log(a) {
        ctx.log.info(a.join(' '))
        return { ok: true }
      },
    }

    ctx.commands.register(COMMAND, async (call: CommandCall) => {
      saw('command', call.from, { argv: call.argv })
      const [verb = '', ...args] = call.argv
      const fn = verbs[verb]
      const out = fn ? await fn(args, call).catch(fail) : { ok: false, error: { code: 'badParams', message: `unknown verb ${verb}` } }
      return { stdout: `${JSON.stringify(out)}\n`, code: out.ok ? 0 : 1 }
    })

    ctx.services
      .watch('test-echo', (state) => saw('services.watch', null, state), { project })
      .catch((e) => saw('services.watch', null, fail(e)))
  },

  async deactivate(reason: StopReason) {
    saw('deactivate', null, reason)
    for (const name of marks) await Deno.writeTextFile(`${dataFolder}/${name}`, `${reason}\n`)
  },

  async check(from: From) {
    saw('check', from, null)
    return { ok: true, message: 'The probe answers.' }
  },

  async setup(step: string, from: From) {
    saw('setup', from, step)
  },
})
