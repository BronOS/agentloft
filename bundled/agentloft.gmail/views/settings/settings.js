// The settings page's own part: who is signed in, what is wrong, and the steps for the Google app. It shows what the
// backend says (account.js) and asks for one thing at a time. No token, secret or client ID ever comes here.

import { view } from '/sdk/1/view.js'
import { shown } from './shown.js'

const $ = (id) => document.getElementById(id)

/** The address of a page of Google's that the problem shown leads to. */
let page
let drawn = false

function draw(account) {
  const now = shown(account)
  const had = document.activeElement
  $('who').textContent = now.who
  $('what').textContent = now.what
  $('sign-in').className = account.hasClient ? 'al-primary' : ''
  $('problem').hidden = !now.problem
  if (now.problem) {
    $('problem').dataset.tone = now.problem.tone
    $('problem-title').textContent = now.problem.title
    $('problem-text').textContent = now.problem.text
  }
  page = now.page?.url
  $('problem-page').textContent = now.page?.label ?? ''

  for (const [id, there] of Object.entries(now.buttons)) $(id).hidden = !there
  // The keys stay on what took the place of the button pressed.
  if (had instanceof HTMLButtonElement && had.closest('.al-set-control, #problem') && had.hidden) {
    document.querySelector('.al-set-control button:not([hidden])')?.focus()
  }

  // Open for the one who has not made the app yet; after that as the person leaves it.
  if (!drawn) $('steps').open = !account.hasClient && account.state === 'signedOut'
  drawn = true
  $('account').hidden = false
  $('off').hidden = true
}

/** Asks the backend; what became of it comes back as the account's state. */
async function ask(what) {
  try {
    const { account } = await view.request({ do: what }, { timeoutMs: 60_000 })
    draw(account)
  } catch {
    $('account').hidden = true
    $('off').textContent =
      view.backend === 'down' ? 'Turn Gmail on in a project, above, to sign in.' : 'Gmail did not answer. Open this page again.'
    $('off').hidden = false
  }
}

/** The second press of a double click must not fall on the button that comes in this one's place. */
const press = (id, act) => $(id).addEventListener('click', (e) => e.detail < 2 && act())
press('sign-in', () => ask('signIn'))
press('problem-sign-in', () => ask('signIn'))
press('cancel', () => ask('cancel'))
press('sign-out', () => ask('signOut'))
press('problem-again', () => ask('recheck'))
press('problem-page', () => page && view.openUrl(page).catch(() => {}))
for (const a of document.querySelectorAll('a[href]')) {
  a.addEventListener('click', (e) => {
    e.preventDefault()
    view.openUrl(a.href).catch(() => {})
  })
}

await view.ready
view.onMessage((m) => m?.account && draw(m.account))
view.onReconnect(() => void ask('look'))
// Nobody is told when a secret is saved, in Settings above: looked at again when the person comes from there.
window.addEventListener('focus', () => void ask('look'))
document.documentElement.addEventListener('pointerenter', () => void ask('look'))
await ask('look')
void ask('check')
