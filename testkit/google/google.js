// Google's stand-in, put in the place of a bundled plugin's `backend/google.js` in a test's own copy of it
// (client/e2e/google.ts): the same exports, and nothing here reaches the network. The API answers from `google.json`
// beside this file, read at each request, so a test changes it while the plugin runs. The sign-in's addresses are Google's
// own names over http, which only a test daemon connects, to server.ts (`netNames`).

export const API = 'https://gmail.googleapis.com'
export const AUTH_URL = 'http://accounts.google.com/o/oauth2/v2/auth'
export const TOKEN_URL = 'http://oauth2.googleapis.com/token'

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const no = (status, reason) => json(status, { error: { code: status, message: 'Made up.', errors: [{ reason }], details: [{ reason }] } })

/** Threads marked read or unread since the start, by id: the file stays as the test wrote it. */
const marked = new Map()
const withMark = (t) => {
  if (!marked.has(t.id)) return t
  const labels = (m) => [...m.labelIds.filter((l) => l !== 'UNREAD'), ...(marked.get(t.id) ? ['UNREAD'] : [])]
  return { ...t, messages: t.messages.map((m) => ({ ...m, labelIds: labels(m) })) }
}

/**
 * `google.json`: { email, threads (as Gmail's `threads.get` answers them), refuse?: true (401, as for a token that was taken
 * away), fail?: { status, reason } }.
 */
export async function send(url, init) {
  const now = JSON.parse(await Deno.readTextFile(new URL('./google.json', import.meta.url)))
  if (!/^Bearer AT-\d+$/.test(init.headers.authorization) || now.refuse) return no(401, 'authError')
  if (now.fail) return no(now.fail.status, now.fail.reason)
  const path = new URL(url).pathname.replace('/gmail/v1/users/me/', '')
  if (init.method === 'GET' && path === 'profile') return json(200, { emailAddress: now.email })
  const [, id, modify] = /^threads\/([^/]+)(\/modify)?$/.exec(path) ?? []
  const thread = now.threads.find((t) => t.id === id)
  if (!thread) return no(404, 'notFound')
  if (init.method === 'POST' && modify) {
    marked.set(id, JSON.parse(init.body).addLabelIds?.includes('UNREAD') ?? false)
    return json(200, withMark(thread))
  }
  return init.method === 'GET' && !modify ? json(200, withMark(thread)) : no(404, 'notFound')
}
