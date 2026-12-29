// Every state the account can be in, what the page says then, and the buttons that show: none may be asked for that is not
// there, and from each the person can go on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GmailError } from '../backend/http.js'
import { PAGES, say, WHYS } from '../backend/words.js'
import { shown } from '../views/settings/shown.js'
import { ID, refusal, rig, settle } from './rig.mjs'

const SAM = { clientId: ID, grant: 'G-0', email: 'sam@harbor.example' }
const limit = { timeout: 5000 }

/** The state's steps, each on a fresh rig. */
const fail = (reason, code) => async (r) => {
  await r.account.signIn()
  r.asked.at(-1).no(reason, code)
  await settle()
}
const gmail = (kind) => async (r) => {
  r.gmail = async () => {
    throw new GmailError(kind, 'no')
  }
  await r.account.check()
}
const renewal = (reason) => async (r) => {
  r.refresh = async () => {
    throw refusal(reason)
  }
  r.now += 3_600_000
  await r.account.check()
}
const client = (clientId, secret) => async (r) => {
  r.values = { clientId }
  if (secret !== undefined) r.secret = secret
  r.account.settings(r.values)
  await r.account.look()
}
const press = (what) => (r) => r.account[what]()
const lock = async (r) => void (r.locked = true)

const OUT = 'Not signed in'
const IN = 'sam@harbor.example'
const NEW = `9${ID}`
/** [state, how it comes about, signed in before, who, the problem, the buttons] */
const TABLE = [
  ['no app yet', [client('', null)], false, OUT, null, 'Sign in'],
  ['no app yet, Sign in pressed', [client('', null), press('signIn')], false, OUT, 'noClient', 'Sign in'],
  ['no client ID', [client('harbor')], false, OUT, 'badId', 'Sign in, Open Clients'],
  ['ready', [], false, OUT, null, 'Sign in'],
  ['waiting', [press('signIn')], false, 'Waiting for Google', null, 'Cancel'],
  ['cancelled', [press('signIn'), press('cancel')], false, OUT, null, 'Sign in'],
  ['No at Google', [fail('denied')], false, OUT, 'denied', 'Sign in'],
  ['a wrong secret', [fail('invalidClient')], false, OUT, 'wrongClient', 'Sign in, Open Clients'],
  ['not finished', [fail('timeout')], false, OUT, 'timeout', 'Sign in'],
  ['from another computer', [fail('elsewhere')], false, OUT, 'elsewhere', 'Sign in'],
  ['another one open', [fail('busy')], false, OUT, 'busy', 'Sign in'],
  ['too many', [fail(undefined, 'limited')], false, OUT, 'limited', 'Sign in'],
  ['an old click', [fail('noClick')], false, OUT, 'noClick', 'Sign in'],
  ['no usable answer', [fail('badResponse')], false, OUT, 'failed', 'Sign in'],
  ['the store locked', [lock, press('signIn')], false, OUT, 'locked', 'Sign in, Check again'],

  ['signed in', [], true, IN, null, 'Sign out'],
  ['signed in, waiting for another', [press('signIn')], true, 'Waiting for Google', null, 'Cancel'],
  ['another client', [client(NEW)], true, IN, 'otherClient', 'Sign in, Sign out'],
  ['another client, the ID wrong', [client('harbor'), press('signIn')], true, IN, 'badId', 'Sign in, Sign out, Open Clients'],
  ['another client, no secret', [client(NEW, null), press('signIn')], true, IN, 'noClient', 'Sign in, Sign out'],
  ['another client, its secret wrong', [client(NEW), fail('invalidClient')], true, IN, 'wrongClient', 'Sign in, Sign out, Open Clients'],
  ['… and put right', [client(NEW), fail('invalidClient'), client(NEW, 'GOCSPX-NEW')], true, IN, 'otherClient', 'Sign in, Sign out'],
  ['another client, No at Google', [client(NEW), fail('denied')], true, IN, 'denied', 'Sign in, Sign out'],
  ['another client, not finished', [client(NEW), fail('timeout')], true, IN, 'timeout', 'Sign in, Sign out'],
  ['another client, too many', [client(NEW), fail(undefined, 'limited')], true, IN, 'limited', 'Sign in, Sign out'],
  ['another client, an old click', [client(NEW), fail('noClick')], true, IN, 'noClick', 'Sign in, Sign out'],
  ['another client, one open', [client(NEW), fail('busy')], true, IN, 'busy', 'Sign in, Sign out'],
  ['another client, elsewhere', [client(NEW), fail('elsewhere')], true, IN, 'elsewhere', 'Sign in, Sign out'],
  ['another client, no usable answer', [client(NEW), fail('badResponse')], true, IN, 'failed', 'Sign in, Sign out'],
  ['another client, the store locked', [client(NEW), lock, press('signIn')], true, IN, 'locked', 'Sign out, Check again'],
  ['the API off', [gmail('apiOff')], true, IN, 'apiOff', 'Sign out, Check again, Open the Gmail API'],
  ['no access to mail', [gmail('scope')], true, IN, 'noAccess', 'Sign in, Sign out'],
  ['refused by the administrator', [gmail('refused')], true, IN, 'refused', 'Sign out, Check again'],
  ['… when it is renewed', [renewal('denied')], true, IN, 'refused', 'Sign out, Check again'],
  ['a limit', [gmail('busy')], true, IN, 'wait', 'Sign out, Check again'],
  ['an odd answer', [gmail('bad')], true, IN, 'odd', 'Sign out, Check again'],
  ['out of reach', [renewal('badResponse')], true, IN, 'network', 'Sign out, Check again'],
  ['ended at Google', [renewal('invalidGrant')], true, OUT, 'ended', 'Sign in, Open Audience'],
  ['the client gone', [renewal('invalidClient')], true, OUT, 'wrongClient', 'Sign in, Open Clients'],
  ['… and another one saved', [renewal('invalidClient'), client(NEW)], true, OUT, null, 'Sign in'],
  ['the grant gone', [renewal('notFound')], true, OUT, 'lost', 'Sign in'],
  ['signed out', [press('signOut')], true, OUT, null, 'Sign in'],
  ['signed out, the store locked', [lock, press('signOut')], true, OUT, 'leaving', 'Sign in, Check again'],
]
const NAMES = { 'sign-in': 'Sign in', 'problem-sign-in': 'Sign in', cancel: 'Cancel', 'sign-out': 'Sign out', 'problem-again': 'Check again' }
const buttonsOf = (page) => Object.entries(page.buttons).flatMap(([id, there]) => (there ? [NAMES[id] ?? page.page.label] : []))

/** The buttons a page's texts ask for. */
function askedFor(page) {
  const said = [page.what, page.problem?.title, page.problem?.text].join(' ')
  const asks = { 'Sign in': /\bsign in\b/i, Cancel: /\bCancel\b/, 'Sign out': /\bsign out\b/i, 'Check again': /\bCheck again\b/ }
  return Object.keys(asks).filter((name) => asks[name].test(said))
}

test('each state: who it says is signed in, what is wrong, and the buttons', limit, async () => {
  const seen = new Set()
  for (const [state, steps, before, who, problem, buttons] of TABLE) {
    const r = rig({ kept: before ? SAM : null })
    await r.begin()
    for (const step of steps) await step(r)
    await settle()
    const page = shown(r.status())
    assert.deepEqual([page.who, r.status().problem?.why ?? null, buttonsOf(page).toSorted().join(', ')], [who, problem, buttons.split(', ').toSorted().join(', ')], state)
    for (const name of askedFor(page)) assert.ok(buttonsOf(page).includes(name), `${state}: asks for ${name}, which is not there`)
    // One Sign in, and always a way on.
    assert.equal(buttonsOf(page).filter((b) => b === 'Sign in').length <= 1, true, state)
    if (problem) seen.add(problem)
  }
  // These two are about which mail is taken: test/source.test.mjs.
  assert.deepEqual(WHYS.filter((w) => !seen.has(w)), ['noLabel', 'pickLabel'], 'a reason that no state here shows')
})

test('no words ask for a button that is not there, whatever the state', () => {
  for (const state of ['signedIn', 'signedOut']) {
    for (const w of WHYS) {
      // Gone together with the account.
      if (state === 'signedIn' && ['ended', 'lost', 'leaving'].includes(w)) continue
      const page = shown({ state, email: null, hasClient: true, problem: say(w) })
      const there = buttonsOf(page)
      for (const name of askedFor(page)) assert.ok(there.includes(name), `${w}, ${state}: ${name}`)
      assert.ok(there.includes('Sign in') || there.includes('Check again'), `${w}, ${state}: a way on`)
    }
  }
  assert.ok(Object.values(PAGES).every((p) => p.label.startsWith('Open ')))
})

test('while looks are held back the page says when the next one is, and nothing once that is past', () => {
  const at = new Date(2026, 11, 28, 21, 0)
  const text = (until) => shown({ state: 'signedIn', email: 'sam@harbor.example', hasClient: true, problem: { ...say('wait'), until } }, at).problem.text
  assert.ok(text(new Date(2026, 11, 28, 22, 40).toISOString()).startsWith(`${say('wait').text} agentloft looks again at `))
  assert.match(text(new Date(2026, 11, 28, 22, 40).toISOString()), /:40/)
  const [today, tomorrow] = [new Date(2026, 11, 28, 22, 40), new Date(2026, 11, 29, 22, 40)].map((d) => text(d.toISOString()))
  assert.ok(tomorrow.length > today.length, 'another day is named')
  for (const none of [undefined, at.toISOString(), 'soon']) assert.equal(text(none), say('wait').text)
})
