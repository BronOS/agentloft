// The settings page's own part: who is signed in, what is wrong, and the steps for the Google app. It shows what the
// backend says (account.js) and asks for one thing at a time. No token, secret or client ID ever comes here.

import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
const MAY = 'Reads mail, and marks it read or unread.'

/** The address of a page of Google's that the problem shown leads to. */
let page
let drawn = false

function draw({ state, email, hasClient, problem }) {
  const signedIn = state === 'signedIn'
  const waiting = state === 'waiting'
  $('who').textContent = waiting ? 'Waiting for Google' : signedIn ? (email ?? 'Your Google account') : 'Not signed in'
  $('what').textContent = waiting
    ? 'Finish the sign-in in your browser. If Google shows an error there, press Cancel and check the client ID, and that the client’s type is “Desktop app”.'
    : signedIn
      ? `Signed in. ${MAY}`
      : hasClient
        ? `Opens Google in your browser. ${MAY}`
        : 'First make your Google app: the steps are below.'

  const had = document.activeElement
  $('sign-in').hidden = signedIn || waiting
  $('sign-in').className = hasClient ? 'al-primary' : ''
  $('cancel').hidden = !waiting
  $('sign-out').hidden = !signedIn
  // The keys stay on what took the place of the button pressed.
  if (had instanceof HTMLButtonElement && had.closest('.al-set-control') && had.hidden) {
    document.querySelector('.al-set-control button:not([hidden])')?.focus()
  }

  $('problem').hidden = !problem
  if (problem) {
    $('problem').dataset.tone = problem.tone
    $('problem-title').textContent = problem.title
    $('problem-text').textContent = problem.text
    $('problem-sign-in').hidden = !(problem.signIn && signedIn)
    $('problem-again').hidden = !problem.again
    $('problem-page').hidden = !problem.page
    page = problem.page?.url
    $('problem-page').textContent = problem.page?.label ?? ''
  }

  // Open for the one who has not made the app yet; after that as the person leaves it.
  if (!drawn) $('steps').open = !hasClient && !signedIn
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
press('problem-again', () => ask('check'))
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
