// The app's own page. The first start: where agentloft runs, how it starts, and the steps as main reports them. Later,
// by the address's part after #: `connect` (another computer's daemon, by its link), `install` (one here), `daemons`
// (the list). Main does the work (the first-run preload), opens the project window, and closes this one then.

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

const PAGES = ['choose', 'connect', 'how', 'daemons', 'progress']
function show(id, focus = true) {
  for (const s of PAGES) $(s).hidden = s !== id
  if (focus) $(id).querySelector('h1')?.focus()
}

/** What the window was opened for; null is the first start. */
let page = null
function route() {
  const asked = location.hash.slice(1)
  page = ['connect', 'install', 'daemons'].includes(asked) ? asked : null
  const install = page === 'install'
  $('how-title').textContent = install ? `Install the daemon on ${mac ? 'this Mac' : 'this computer'}` : 'How should agentloft start?'
  $('how-lede').textContent = install
    ? 'Projects, terminals and agents can then live here too. It listens on localhost only. Your other connections stay.'
    : 'agentloft is a small background program. The app is a window onto it.'
  $('how-go').textContent = install ? 'Install' : 'Start agentloft'
  $('back').textContent = install ? 'Cancel' : 'Back'
  $('connect-back').textContent = page === 'connect' ? 'Cancel' : 'Back'
  show(page === null ? 'choose' : install ? 'how' : page, page !== null)
  // Enter continues, and the page stays at its top: the heading first, as it reads.
  if (page === null) $('continue').focus({ preventScroll: true })
  if (page === 'connect') $('link').focus()
}
addEventListener('hashchange', route)
route()

$('choose').addEventListener('submit', (e) => {
  e.preventDefault()
  if (new FormData(e.currentTarget).get('where') === 'far') {
    show('connect')
    $('link').focus()
  } else show('how')
})
$('back').addEventListener('click', () => (page === 'install' ? bridge.close() : show('choose')))

// ── connect ──

const link = $('link')
function wrong(text) {
  $('link-error').textContent = text ?? ''
  $('link-error').hidden = !text
  if (text) {
    link.setAttribute('aria-invalid', 'true')
    link.focus()
  } else link.removeAttribute('aria-invalid')
}
link.addEventListener('input', () => wrong(null))
$('connect-back').addEventListener('click', () => (page === 'connect' ? bridge.close() : show(page ?? 'choose')))
$('connect').addEventListener('submit', async (e) => {
  e.preventDefault()
  if ($('connect-go').disabled) return
  wrong(null)
  $('connect-go').disabled = true
  $('connecting').textContent = 'Connecting…'
  // On success main opens the window and closes this one.
  const text = await bridge.connect(link.value).catch(() => 'The app could not connect. Try again.')
  $('connecting').textContent = ''
  $('connect-go').disabled = false
  wrong(text)
})
$('copy').addEventListener('click', () => {
  // The app gives its pages no clipboard: the command is selected and copied as the person would.
  const range = document.createRange()
  range.selectNodeContents(document.querySelector('.cmd code'))
  getSelection().removeAllRanges()
  getSelection().addRange(range)
  if (document.execCommand('copy')) $('copy').textContent = 'Copied'
})

// ── the list ──

const STATES = { answering: 'connected', away: 'not answering', notAllowed: 'does not allow this app any more', none: 'no daemon installed' }
function act(label, what, danger) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = danger ? 'al-small al-danger' : 'al-small'
  b.textContent = label
  b.addEventListener('click', () => {
    $('rows-error').hidden = true
    Promise.resolve(what()).catch((e) => {
      $('rows-error').textContent = String(e?.message ?? e).replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
      $('rows-error').hidden = false
    })
  })
  return b
}
function draw(rows) {
  $('rows').replaceChildren(
    ...rows.map((d) => {
      const li = document.createElement('li')
      const t = document.createElement('span')
      t.className = 't'
      const small = document.createElement('small')
      small.textContent = [d.id === 'here' ? '' : d.url, STATES[d.state]].filter(Boolean).join(' · ')
      t.append(d.name, document.createElement('br'), small)
      li.append(t)
      if (d.state === 'none') li.append(act('Install…', () => void (location.hash = 'install')))
      else if (d.state === 'notAllowed') li.append(act('Connect…', () => void (location.hash = 'connect')))
      else li.append(act('Open', () => bridge.openDaemon(d.id)))
      if (d.id !== 'here') li.append(act('Remove', () => bridge.forgetDaemon(d.id), true))
      return li
    }),
  )
}
bridge?.onDaemons(draw)
bridge?.daemons().then(draw, () => {})
$('add').addEventListener('click', () => void (location.hash = 'connect'))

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
