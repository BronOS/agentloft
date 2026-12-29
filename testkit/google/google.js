// Google's stand-in, put in the place of a bundled plugin's `backend/google.js` in a test's own copy of it
// (client/e2e/google.ts): the same exports, and nothing here reaches the network. The API is mailbox.js, with the mails of
// `google.json` beside this file. That is read at each request, so a test changes it while the plugin runs. The sign-in's addresses
// are Google's own names over http, which only a test daemon connects, to server.ts (`netNames`).

import { Mailbox, no } from './mailbox.js'

export const API = 'https://gmail.googleapis.com'
export const AUTH_URL = 'http://accounts.google.com/o/oauth2/v2/auth'
export const TOKEN_URL = 'http://oauth2.googleapis.com/token'

const mailbox = new Mailbox()
/** The threads as the file had them last: one that is the same there keeps the marks it got here. */
let filed = new Map()

function file({ email, now, labels = [], attachments = {}, threads }) {
  mailbox.email = email
  mailbox.attachments = attachments
  // The mails have fixed dates, and so has the day on which they are read.
  mailbox.now = () => Date.parse(now)
  mailbox.label(...labels)
  const next = new Map(threads.map((t) => [t.id, JSON.stringify(t)]))
  for (const t of threads) if (filed.get(t.id) !== next.get(t.id)) mailbox.put(t)
  for (const id of filed.keys()) if (!next.has(id)) mailbox.remove(id)
  filed = next
}

/**
 * `google.json`: { email, now, threads (as Gmail's `threads.get` answers them), labels?: [{ id, name }], attachments?:
 * { [attachmentId]: base64url }, refuse?: true (401, as for
 * a token that was taken away), fail?: { status, reason, retryAfter? } }.
 */
export async function send(url, init) {
  const now = JSON.parse(await Deno.readTextFile(new URL('./google.json', import.meta.url)))
  if (!/^Bearer AT-\d+$/.test(init.headers.authorization) || now.refuse) return no(401, 'authError')
  if (now.fail) return no(now.fail.status, now.fail.reason, now.fail.retryAfter ? { 'retry-after': now.fail.retryAfter } : {})
  file(now)
  return mailbox.answer(url, init)
}
