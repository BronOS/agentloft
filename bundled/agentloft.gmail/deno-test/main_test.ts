// The backend against a fake ctx, with Google's stand-in in the place of backend/google.js (import_map.json): what the page
// asks and is told. Deno runs it (the node tests in test/ cannot import `agentloft:plugin`). From the plugin's folder, with
// the pinned Deno:
// deno test --no-config --no-remote --no-npm --import-map=deno-test/import_map.json
//   --allow-read=.,../../sdk,../../testkit/google deno-test/

import plugin from '../backend/main.ts'
import { SCOPE } from '../backend/account.js'
import { API, AUTH_URL, send } from '../backend/google.js'
import { call } from '../backend/http.js'

function assertEquals(got: unknown, want: unknown) {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)]
  if (a !== b) throw new Error(`got ${a}, want ${b}`)
}

// deno-lint-ignore no-explicit-any -- the fake plays every handler's host side
type Handler = (...args: any[]) => any

const ID = '4821-harbor.apps.googleusercontent.com'
const token = (accessToken: string) => ({
  grant: 'G-1',
  accessToken,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  grantedScopes: [SCOPE],
})

/** A ctx that keeps its handlers, so a test can play the page and the host. */
async function started(kept: Record<string, string> = {}) {
  const on: Record<string, Handler> = {}
  const posted: unknown[] = []
  const secrets = new Map(Object.entries(kept))
  const marks = new Map<string, unknown>()
  const asked: { provider: { authUrl: string }; done: (t: unknown) => void }[] = []
  const reg = { dispose() {} }
  const ctx = {
    secrets: {
      get: (k: string) => Promise.resolve(secrets.get(k) ?? null),
      set: (k: string, v: string) => (secrets.set(k, v), Promise.resolve()),
      delete: (k: string) => (secrets.delete(k), Promise.resolve()),
    },
    storage: {
      app: {
        get: (k: string) => Promise.resolve(marks.has(k) ? { value: marks.get(k), revision: 1 } : null),
        set: (k: string, v: unknown) => (marks.set(k, v), Promise.resolve()),
        delete: (k: string) => (marks.delete(k), Promise.resolve()),
      },
    },
    settings: {
      get: () => Promise.resolve({ clientId: ID }),
      secret: () => Promise.resolve('GOCSPX-made-up'),
      watch: (h: Handler) => (h({ clientId: ID }), Promise.resolve(reg)),
    },
    oauth: {
      authorize: (provider: { authUrl: string }) => new Promise((done) => asked.push({ provider, done })),
      refresh: () => Promise.resolve(token('AT-2')),
      forget: () => Promise.resolve(),
    },
    views: {
      onMessage: (view: string, h: Handler) => ((on[view] = h), reg),
      watch: (_: string, h: Handler) => (h([{ post: (m: unknown) => (posted.push(m), Promise.resolve()) }]), Promise.resolve(reg)),
    },
  }
  // deno-lint-ignore no-explicit-any -- a fake of the parts it uses
  await plugin.activate(ctx as any)
  return { ask: (m: unknown) => on.account!(m), posted, secrets, asked }
}
const settle = () => new Promise((go) => setTimeout(go, 20))

Deno.test('the stand-in has the exports of the real one', async () => {
  assertEquals([API, AUTH_URL.startsWith('http://accounts.google.com/')], ['https://gmail.googleapis.com', true])
  // By its address, past the import map.
  const real = await Deno.readTextFile(new URL('../backend/google.js', import.meta.url))
  const standIn = await import('../backend/google.js')
  const names = [...real.matchAll(/^export const (\w+)/gm)].map((m) => m[1]).sort()
  assertEquals(Object.keys(standIn).sort(), names)
})

Deno.test('Sign in answers at once, and the page is told when it is done', async () => {
  const p = await started()
  const { account } = await p.ask({ do: 'signIn' })
  assertEquals([account.state, p.asked.length], ['waiting', 1])
  p.asked[0]!.done(token('AT-1'))
  await settle()
  assertEquals(p.posted.at(-1), { account: { state: 'signedIn', email: 'sam@harbor.example', hasClient: true, problem: null } })
  assertEquals((await p.ask({ do: 'signOut' })).account.state, 'signedOut')
  assertEquals(p.secrets.size, 0)
})

Deno.test('a sign-in kept from before is looked at when the backend starts', async () => {
  const p = await started({ account: JSON.stringify({ clientId: ID, grant: 'G-1' }) })
  await settle()
  assertEquals((await p.ask({ do: 'look' })).account.email, 'sam@harbor.example')
})

Deno.test('a message that asks nothing it knows changes nothing', async () => {
  const p = await started()
  for (const m of [null, 'signIn', ['signIn'], {}, { do: 'delete' }, { do: { signIn: true } }]) {
    assertEquals((await p.ask(m)).account.state, 'signedOut')
  }
  assertEquals(p.asked.length, 0)
})

Deno.test('the read mark goes to the thread, and a thread that is gone says so', async () => {
  const labels = async () => {
    const headers = { authorization: 'Bearer AT-1' }
    const res = await send(`${API}/gmail/v1/users/me/threads/18f0a1`, { method: 'GET', headers })
    return (await res.json()).messages.map((m: { labelIds: string[] }) => m.labelIds.includes('UNREAD'))
  }
  assertEquals(await labels(), [false, true])
  await call('setUnread', { thread: '18f0a1', unread: false }, { token: 'AT-1' })
  assertEquals(await labels(), [false, false])
  await call('setUnread', { thread: '18f0a1', unread: true }, { token: 'AT-1' })
  assertEquals(await labels(), [true, true])
  const gone = await call('setUnread', { thread: 'gone', unread: true }, { token: 'AT-1' }).catch((e) => e)
  assertEquals(gone.kind, 'notFound')
})
