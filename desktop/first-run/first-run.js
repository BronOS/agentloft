// The first-run page: two choices, then the steps as main reports them. All it can do is `start(how)` and listen to
// `onProgress` (the first-run preload); main opens the project window and closes this one once agentloft answers.

const bridge = window.agentloftFirstRun
const mac = bridge?.platform === 'mac'
// A throwaway data folder (AGENTLOFT_DATA_DIR) gets no login item: the choice is shown, and why it is not offered.
const throwaway = bridge?.throwaway === true
const $ = (id) => document.getElementById(id)

for (const el of document.querySelectorAll('[data-here]')) el.textContent = mac ? 'this Mac' : 'this computer'
for (const el of document.querySelectorAll('[data-service]')) el.textContent = mac ? 'a login item (a launchd agent)' : 'a systemd user service'
for (const el of document.querySelectorAll('[data-file]')) {
  el.textContent = mac ? '~/Library/LaunchAgents/dev.agentloft.daemon.plist' : '~/.config/systemd/user/agentloft.service'
}

if (throwaway) {
  const login = document.querySelector('input[name="how"][value="login"]')
  const card = login.closest('.choice')
  login.disabled = true
  card.setAttribute('aria-disabled', 'true')
  const chip = card.querySelector('.al-chip')
  chip.removeAttribute('data-tone')
  chip.textContent = 'Not for this folder'
  card.querySelector('.what').textContent = 'This run uses a throwaway data folder (AGENTLOFT_DATA_DIR), which gets no login item.'
  const app = document.querySelector('input[name="how"][value="app"]')
  app.checked = true
  app.closest('.choice').querySelector('.what').textContent = 'For this session only: a throwaway run is not remembered, so the next launch asks again.'
}

function show(id) {
  for (const s of ['choose', 'how', 'progress']) $(s).hidden = s !== id
  const h = $(id).querySelector('h1')
  if (id !== 'choose') h?.focus()
}

// Enter continues, and the page stays at its top: the heading first, as it reads (autofocus would scroll to the button).
$('continue').focus({ preventScroll: true })

$('choose').addEventListener('submit', (e) => {
  e.preventDefault()
  show('how')
})
$('back').addEventListener('click', () => show('choose'))

const STEPS = {
  login: { title: 'Adding the login item', todo: '', done: mac ? 'launchd agent dev.agentloft.daemon' : 'agentloft.service, enabled' },
  start: { title: 'Starting agentloft', todo: throwaway ? 'for this session only' : '', done: '' },
  signin: { title: 'Signing this app in', todo: 'with this computer’s own key, no link needed', done: 'with this computer’s own key, no link needed' },
}
const WORDS = { done: 'done', busy: 'working', failed: 'failed', todo: 'not started', skipped: 'skipped' }
const rows = new Map()
let how = 'login'

function mark(state) {
  if (state === 'done') {
    const s = document.createElement('span')
    s.className = 'ok'
    s.innerHTML = '<svg class="al-i" viewBox="0 0 24 24" role="img" aria-label="done"><path d="M5 12l5 5 9-10"/></svg>'
    return s
  }
  if (state === 'skipped') {
    const s = document.createElement('span')
    s.className = 'skip'
    s.innerHTML = '<svg class="al-i" viewBox="0 0 24 24" role="img" aria-label="skipped"><path d="M6 12h12"/></svg>'
    return s
  }
  const s = document.createElement('span')
  s.className = 'al-st'
  s.dataset.st = { busy: 'busy', failed: 'exited', todo: 'unknown' }[state]
  s.setAttribute('role', 'img')
  s.setAttribute('aria-label', WORDS[state])
  return s
}

function setRow(step, state, text) {
  const li = rows.get(step)
  if (!li) return
  li.dataset.st = state
  li.replaceChildren(mark(state), li.querySelector('.t'))
  li.querySelector('small').textContent = text ?? (state === 'done' ? STEPS[step].done : STEPS[step].todo)
}

function begin() {
  const list = $('progress').querySelector('.steps')
  rows.clear()
  list.replaceChildren()
  for (const step of how === 'login' || throwaway ? ['login', 'start', 'signin'] : ['start', 'signin']) {
    const li = document.createElement('li')
    const t = document.createElement('span')
    t.className = 't'
    t.append(STEPS[step].title, document.createElement('br'), document.createElement('small'))
    li.append(t)
    list.append(li)
    rows.set(step, li)
    setRow(step, 'todo')
  }
  $('progress-title').textContent = 'Starting agentloft…'
  $('progress-note').textContent = 'This takes a few seconds the first time.'
  $('failed').hidden = true
  $('log').hidden = true
  $('show-log').setAttribute('aria-expanded', 'false')
  show('progress')
  bridge.start(how).catch(() => progress({ step: 'start', state: 'failed', text: 'The app could not start agentloft.' }))
}

function progress(p) {
  if (!p || typeof p.step !== 'string' || !rows.has(p.step)) return
  const [first, ...rest] = String(p.text ?? '').split('\n')
  if (p.state === 'failed') {
    setRow(p.step, 'failed', first)
    $('progress-title').textContent = 'agentloft did not start'
    $('progress-note').textContent = ''
    $('failed-title').textContent = p.step === 'login' ? 'The login item was not added' : p.step === 'signin' ? 'The app was not let in' : 'agentloft did not answer'
    $('failed-text').textContent =
      p.step === 'login'
        ? 'Nothing was started. Try again, or open the log to see why.'
        : p.step === 'signin'
          ? 'agentloft is running but did not let this app in. Try again, or open the log to see why.'
          : 'Try again, or open the log to see why.'
    $('log').textContent = rest.join('\n').trim() || first
    $('failed').hidden = false
    return
  }
  setRow(p.step, p.state, (p.state === 'done' || p.state === 'skipped') && p.text ? p.text : undefined)
  if (p.state === 'done' || p.state === 'skipped') $('said').textContent = `${STEPS[p.step].title}: ${WORDS[p.state]}`
}

$('how').addEventListener('submit', (e) => {
  e.preventDefault()
  how = new FormData(e.currentTarget).get('how') === 'app' ? 'app' : 'login'
  begin()
})
$('again').addEventListener('click', begin)
$('show-log').addEventListener('click', (e) => {
  const open = $('log').hidden
  $('log').hidden = !open
  e.currentTarget.setAttribute('aria-expanded', String(open))
  e.currentTarget.textContent = open ? 'Hide the log' : 'Show the log'
})

bridge?.onProgress(progress)
