// The bench's own plugin, also the runtime tests' probe: `aloft bench <verb> [arg]` runs one verb in its backend and
// prints `{"ok": true, "value": ...}` or `{"ok": false, "error": "..."}`.
//
// Verbs: `from` prints who ran the command; `echo <text>`; `big <n>` answers n bytes; `exec <argv | {argv, cwd} as JSON>` runs a program of its `run` list; `log <text>` writes a line to stderr (the plugin's log); `busy <ms>` reads and writes its store in a loop for that long; `exit <code>` ends the backend (a crash); `spawn <{argv, stdin?} as JSON>`
// spawns a program and answers its status and stdout once it exits (a piped stdin is kept open); and the reaches a backend
// must never have: `env <name>`, `dlopen <path>`, `import <specifier>`, `read <path>`, `unix <path>`,
// `tcp <host:port>`.

import { definePlugin } from 'agentloft:plugin'

type Verb = (arg: string) => Promise<unknown>

export default definePlugin({
  activate(ctx) {
    const store = ctx.storage.project()
    const verbs: Record<string, Verb> = {
      echo: async (arg) => arg,
      big: async (arg) => 'a'.repeat(Number(arg)),
      exit: (arg) => Deno.exit(Number(arg)),
      log: async (arg) => {
        console.error(arg)
        return null
      },
      busy: async (arg) => {
        const until = Date.now() + Number(arg)
        let rounds = 0
        while (Date.now() < until) {
          await store.set('busy', rounds)
          await store.get('busy')
          rounds++
        }
        return rounds
      },
      exec: async (arg) => {
        const asked = JSON.parse(arg)
        const [argv, options] = Array.isArray(asked) ? [asked, {}] : [asked.argv, asked]
        const done = await ctx.processes.exec(argv, { cwd: options.cwd })
        const text = (b: Uint8Array) => new TextDecoder().decode(b)
        return { code: done.code, stdout: text(done.stdout), stderr: text(done.stderr) }
      },
      spawn: async (arg) => {
        const asked = JSON.parse(arg)
        const child = await ctx.processes.spawn(asked.argv, { stdin: asked.stdin })
        // A piped stdin's writer stays open, as a long-lived program's would.
        child.stdin?.getWriter()
        const [status, stdout] = await Promise.all([child.status, new Response(child.stdout).text()])
        return { status, stdout }
      },
      env: async (arg) => Deno.env.get(arg),
      dlopen: async (arg) => Deno.dlopen(arg, {}),
      import: async (arg) => Object.keys(await import(arg)),
      read: async (arg) => (await Deno.readFile(arg)).length,
      unix: async (arg) => {
        const conn = await Deno.connect({ transport: 'unix', path: arg })
        conn.close()
        return 'connected'
      },
      tcp: async (arg) => {
        const at = arg.lastIndexOf(':')
        const conn = await Deno.connect({ hostname: arg.slice(0, at), port: Number(arg.slice(at + 1)) })
        conn.close()
        return 'connected'
      },
    }
    ctx.commands.register('bench', async ({ argv, from }) => {
      const [name, arg = ''] = argv
      if (name === 'from') return { stdout: JSON.stringify({ ok: true, value: from }) }
      const verb = verbs[name]
      if (!verb) return { stdout: JSON.stringify({ ok: false, error: `no verb ${name}` }), code: 2 }
      try {
        return { stdout: JSON.stringify({ ok: true, value: (await verb(arg)) ?? null }) }
      } catch (e) {
        return { stdout: JSON.stringify({ ok: false, error: String(e) }), code: 1 }
      }
    })
  },
})
