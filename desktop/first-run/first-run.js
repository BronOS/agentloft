// The app's own page. The first start: where agentloft runs, how it starts, and the steps as main reports them. Later,
// by the address's part after #: `connect` (another computer's daemon, over SSH or by its link), `reconnect` (one over SSH
// that a window waits for), `update` (a new version on one over SSH), `install` (one here), `daemons` (the list). Main does
// the work (the first-run preload), opens the project window, and closes this one then.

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
/** `update` was opened from the list, which it goes back to. */
let fromList = false
function route() {
  const asked = location.hash.slice(1)
  fromList = page === 'daemons'
  page = ['connect', 'reconnect', 'update', 'install', 'daemons'].includes(asked) ? asked : null
  if (page === 'update') {
    installing = null
    agreed = null
    return void update()
  }
  const install = page === 'install'
  $('how-title').textContent = install ? `Install the daemon on ${mac ? 'this Mac' : 'this computer'}` : 'How should agentloft start?'
  $('how-lede').textContent = install
    ? 'Projects, terminals and agents can then live here too. It listens on localhost only. Your other connections stay.'
    : 'agentloft is a small background program. The app is a window onto it.'
  $('how-go').textContent = install ? 'Install' : 'Start agentloft'
  $('back').textContent = install ? 'Cancel' : 'Back'
  const again = page === 'reconnect'
  $('connect-back').textContent = page === 'connect' || again ? 'Cancel' : 'Back'
  fields()
  show(page === null ? 'choose' : install ? 'how' : again ? 'connect' : page, page !== null)
  // Enter continues, and the page stays at its top: the heading first, as it reads.
  if (page === null) $('continue').focus({ preventScroll: true })
  if (page === 'connect') $('to').focus()
  if (again) void reconnect()
}
addEventListener('hashchange', route)

$('choose').addEventListener('submit', (e) => {
  e.preventDefault()
  if (new FormData(e.currentTarget).get('where') === 'far') {
    show('connect')
    $('to').focus()
  } else show('how')
})
$('back').addEventListener('click', () => (page === 'install' ? bridge.close() : show('choose')))

// ── connect ──

const form = $('connect')
let busy = false

/** Shows the fields of the chosen way, and of the chosen way to sign in. */
function fields() {
  const way = form.elements.way.value
  for (const el of form.querySelectorAll('.way')) el.hidden = el.dataset.way !== way
  for (const el of form.querySelectorAll('[data-auth]')) el.hidden = el.dataset.auth !== $('auth').value
}
/** What went wrong, under the form's fields, and the field it is about. */
function wrong(w) {
  $('connect-error').textContent = w?.text ?? ''
  $('wrong-cmd').hidden = !w?.command
  $('wrong-cmd').querySelector('code').textContent = w?.command ?? ''
  $('wrong').hidden = !w?.text
  for (const el of form.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid')
  if (!w?.text) return
  const at = $(w.field ?? '')
  if (at && !at.closest('[hidden]')) {
    at.setAttribute('aria-invalid', 'true')
    // Beside the field it is about.
    at.closest('.al-field').append($('wrong'))
    at.focus()
  } else {
    form.querySelector('.foot').before($('wrong'))
    $('connect-go').focus()
  }
}
function setBusy(text) {
  busy = text !== null
  $('connecting').textContent = text ?? ''
  for (const el of form.elements) if (el !== $('connect-back')) el.disabled = busy
  $('connect-back').textContent = busy || page === 'connect' || page === 'reconnect' ? 'Cancel' : 'Back'
}
/** The try being made, for Try again on an install's steps. */
let tried = null
/** One try, whichever way: on success main opens the window and closes this one. */
async function attempt(text, run) {
  tried = { text, run }
  wrong(null)
  setBusy(text)
  const w = await run().catch(() => ({ text: 'The app could not connect. Try again.' }))
  setBusy(null)
  // An install under way tells its own end; one tried again may fail before it begins.
  if (!installing) w && wrong(w)
  else if (!installing.live && w) installed(w)
  return w
}
function addKey(key) {
  if (![...$('key').options].some((o) => o.value === key)) $('key').add(new Option(key, key))
  $('key').value = key
}

form.addEventListener('change', (e) => {
  if (e.target.name === 'way' || e.target.id === 'auth') {
    wrong(null)
    fields()
  }
})
form.addEventListener('input', (e) => {
  if (e.target.hasAttribute('aria-invalid')) wrong(null)
})
const HOST = (to) => to.trim().replace(/^ssh\s+/, '').split('@').at(-1)
form.addEventListener('submit', async (e) => {
  e.preventDefault()
  if (busy) return
  if (form.elements.way.value === 'link') return void attempt('Connecting…', () => bridge.connect($('link').value).then((text) => text && { text, field: 'link' }))
  const asked = { to: $('to').value, port: $('port').value, auth: $('auth').value, key: $('key').value, password: $('auth').value === 'pass' ? $('pass').value : '' }
  const w = await attempt(asked.to.trim() ? `Connecting to ${HOST(asked.to)}…` : '', () => bridge.connectSsh(asked))
  // Not kept here either, once there is nothing to try again with it.
  if (w && w.field !== 'port') $('pass').value = ''
  if (!w?.step) asked.password = ''
})
$('connect-back').addEventListener('click', () => {
  if (busy) return void bridge.cancelConnect()
  if (page === 'connect' || page === 'reconnect') return void bridge.close()
  show(page ?? 'choose')
})
$('choose-key').addEventListener('click', async () => {
  const file = await bridge.chooseKey()
  if (file) addKey(file)
})
bridge?.keys().then((keys) => {
  const chosen = $('key').value
  for (const k of keys) addKey(k)
  $('key').value = chosen || (keys.find((k) => k.endsWith('/id_ed25519')) ?? keys[0] ?? '')
}, () => {})
for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', () => {
    // The app gives its pages no clipboard: the command is selected and copied as the person would.
    const range = document.createRange()
    range.selectNodeContents(b.parentElement.querySelector('code'))
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    if (document.execCommand('copy')) b.textContent = 'Copied'
  })
}

/** A window's server over SSH, connected again: its form as it was, already under way. */
async function reconnect() {
  const spec = await bridge.reconnecting()
  if (!spec) return
  form.elements.way.value = 'ssh'
  $('to').value = spec.to
  $('port').value = spec.port ?? ''
  $('auth').value = spec.auth
  if (spec.key) addKey(spec.key)
  fields()
  await attempt(`Connecting to ${HOST(spec.to)}…`, () => bridge.reconnect())
}

/** agentloft on a server over SSH, updated: the question first, then the steps. The window there goes on meanwhile. */
let trying = false
/** The server's name. */
let host = null
async function update() {
  if (installing) installing.over = false
  setRows([], STEPS)
  $('progress-title').textContent = 'Updating agentloft'
  $('progress-note').textContent = ''
  $('progress-back').textContent = 'Cancel'
  $('progress-back').hidden = false
  show('progress')
  trying = true
  host = await bridge.updating().catch(() => null)
  if (host) $('progress-title').textContent = `Updating agentloft on ${host}`
  const w = await bridge.update().catch(() => ({ text: 'The app could not update it.' }))
  trying = false
  $('progress-note').textContent = ''
  // Done: main closes this page, unless it says that agentloft stops at logout.
  if (!w) return
  if (w.cancelled) return leaveUpdate()
  // One that came to its steps says it there.
  if (w.step) return
  $('failed-title').textContent = 'agentloft was not updated'
  $('failed-text').textContent = [w.text, w.command].filter(Boolean).join(' ')
  $('show-log').hidden = true
  $('failed').hidden = false
  $('progress-back').textContent = 'Close'
}
function leaveUpdate() {
  if (page !== 'update') return
  installing = null
  agreed = null
  if (fromList) location.hash = 'daemons'
  else void bridge.close()
}

// ── what ssh asks ──

const RESTARTS = 'It restarts there: programs running in its tabs stop. Your tabs come back, and agents resume.\n\nIt keeps running after you disconnect; if that needs an administrator, sudo is used for that one setting.'
const NOT_KEPT = 'ssh asks for it. agentloft does not keep it.'
const ASKS = {
  hostKey: (q) => ({ title: `Is this ${q.host}?`, text: 'This computer has not connected to it before. Its key is:', yes: 'Connect', note: 'ssh remembers your answer, so it asks once.' }),
  passphrase: (q) => ({ title: 'Passphrase for your key', label: q.key, yes: 'Continue', help: NOT_KEPT }),
  password: (q) => ({ title: 'Password', label: q.who, yes: 'Continue', help: NOT_KEPT }),
  text: (q) => ({ title: 'ssh asks', label: q.text, yes: 'Continue', help: NOT_KEPT }),
  confirm: (q) => ({ title: 'ssh asks', text: q.text, yes: 'Yes' }),
  notice: (q) => ({ title: 'ssh waits for you', text: q.text }),
  install: (q) =>
    q.works
      ? { title: `Update agentloft on ${q.host}?`, text: `It has version ${q.was}, and this app brings ${q.comes}.\n\n${RESTARTS}`, yes: 'Update', no: 'Later' }
      : q.old
        ? { title: `Update agentloft on ${q.host}?`, text: `It is older than this app, so the two cannot work together.\n\n${RESTARTS}`, yes: 'Update' }
        : { title: `${q.host} has no agentloft`, text: `Install it there? It goes into your home folder and starts by itself. Your terminals and agents then run on ${q.host}.\n\nIt keeps running after you disconnect; if that needs an administrator, sudo is used for that one setting.`, yes: 'Install' },
}
/** Try again on an install's steps is a yes to the same question. */
let agreed = null
let asking = null
function answer(value) {
  if (!asking) return
  const { id } = asking
  asking = null
  $('ask-value').value = ''
  $('ask').close()
  void bridge.answer(id, value)
}
bridge?.onQuestion((said) => {
  asking = null
  $('ask-value').value = ''
  if ($('ask').open) $('ask').close()
  if (!said) return
  asking = said
  const { q, again } = said
  if (q.kind === 'sudo') return askSudo(q, again)
  if (q.kind === 'install' && agreed === `${q.old} ${q.host}`) return answer('yes')
  const a = ASKS[q.kind](q)
  $('ask-title').textContent = a.title
  $('ask-text').textContent = a.text ?? ''
  $('ask-text').hidden = !a.text
  $('ask-code').textContent = q.fingerprint ?? ''
  $('ask-code').hidden = !q.fingerprint
  $('ask-label').textContent = a.label ?? ''
  $('ask-field').hidden = !a.label && !a.note
  $('ask-label').hidden = $('ask-value').hidden = !a.label
  $('ask-again').hidden = !(again && a.label)
  $('ask-help').textContent = a.help ?? a.note ?? ''
  $('ask-yes').textContent = a.yes ?? ''
  $('ask-yes').hidden = !a.yes
  $('ask-no').textContent = a.no ?? 'Cancel'
  $('ask').showModal()
  // Whether it is the right server is worth a look first: Enter alone does not say yes.
  if (a.label) $('ask-value').focus()
  else if (q.kind === 'install' && !q.old) $('ask-yes').focus()
  else $('ask-no').focus()
})

/** After an install's steps, on their page: sudo's password, so that agentloft stays there after logout. */
function askSudo(q, again) {
  $('sudo-text').textContent = `${q.host} stops agentloft and your agents when you disconnect. Your sudo password there lets them keep running.`
  $('sudo-label').textContent = `sudo password for ${q.user}`
  $('sudo-again').textContent = again ? `${q.host} did not take this password. Try again.` : ''
  $('sudo-again').hidden = !again
  $('sudo-value').removeAttribute('aria-invalid')
  if (again) $('sudo-value').setAttribute('aria-invalid', 'true')
  sudoBusy(false)
  $('progress-title').textContent = `One more thing on ${q.host}`
  $('progress-back').hidden = true
  $('sudo').hidden = false
  $('sudo-value').focus()
}
function sudoBusy(busy) {
  $('sudo-value').readOnly = $('sudo-no').disabled = $('sudo-yes').disabled = busy
  $('sudo-yes').textContent = busy ? 'Setting it…' : 'Keep them running'
}
function sudoOver() {
  if ($('sudo').hidden) return
  $('sudo').hidden = true
  $('sudo-value').value = ''
  $('progress-title').textContent = installTitle()
  $('progress-back').hidden = false
}
$('sudo').addEventListener('submit', (e) => {
  e.preventDefault()
  const typed = $('sudo-value').value
  if (asking?.q.kind !== 'sudo') return
  $('sudo-value').value = ''
  sudoBusy(true)
  answer(typed)
})
$('sudo-value').addEventListener('input', () => {
  $('sudo-value').removeAttribute('aria-invalid')
  $('sudo-again').hidden = true
})
$('sudo-no').addEventListener('click', () => {
  answer(null)
  sudoOver()
})
$('ask-form').addEventListener('submit', (e) => {
  e.preventDefault()
  if (asking?.q.works) $('progress-note').textContent = `Connecting to ${asking.q.host}…`
  if (asking) answer(['hostKey', 'confirm', 'install'].includes(asking.q.kind) ? 'yes' : $('ask-value').value)
})
$('ask-no').addEventListener('click', () => (asking?.q.kind === 'notice' ? void bridge.cancelConnect() : answer(null)))
$('ask').addEventListener('cancel', (e) => {
  e.preventDefault()
  $('ask-no').click()
})

// ── the list ──

const STATES = { answering: 'connected', away: 'not answering', notAllowed: 'does not allow this app any more', asks: 'needs you to sign in again', none: 'no daemon installed' }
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
      small.textContent = [d.id === 'here' ? '' : d.url, STATES[d.state], d.update ? `version ${d.update.was}, older than this app` : ''].filter(Boolean).join(' · ')
      t.append(d.name, document.createElement('br'), small)
      li.append(t)
      if (d.state === 'none') li.append(act('Install…', () => void (location.hash = 'install')))
      else if (d.state === 'notAllowed') li.append(act('Connect…', () => void (location.hash = 'connect')))
      else li.append(act('Open', () => bridge.openDaemon(d.id)))
      if (d.update) li.append(act('Update…', () => bridge.updateDaemon(d.id)))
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

/** The words of the steps that are shown. */
let words = STEPS
function setRow(step, state, text) {
  const li = rows.get(step)
  if (!li) return
  // Drawn anew only when it changes: a download says how far it is many times.
  if (li.dataset.st !== state) {
    li.dataset.st = state
    li.replaceChildren(mark(state), li.querySelector('.t'))
  }
  const small = li.querySelector('small')
  small.textContent = text ?? (state === 'done' ? words[step].done : words[step].todo)
  // One line while there is nothing to add; the first start's steps keep their height.
  small.previousElementSibling.hidden = words !== STEPS && small.textContent === ''
}
function setRows(steps, said) {
  const list = $('progress').querySelector('.steps')
  words = said
  rows.clear()
  list.replaceChildren()
  for (const step of steps) {
    const li = document.createElement('li')
    const t = document.createElement('span')
    t.className = 't'
    t.append(words[step].title, document.createElement('br'), document.createElement('small'))
    li.append(t)
    list.append(li)
    rows.set(step, li)
    setRow(step, 'todo')
  }
  for (const id of ['failed', 'log', 'sudo', 'stops', 'progress-back', 'progress-open']) $(id).hidden = true
  $('show-log').hidden = false
  $('show-log').textContent = 'Show the log'
  $('show-log').setAttribute('aria-expanded', 'false')
}

function begin() {
  setRows(how === 'login' || throwaway ? ['login', 'start', 'signin'] : ['start', 'signin'], STEPS)
  $('progress-title').textContent = 'Starting agentloft…'
  $('progress-note').textContent = 'This takes a few seconds the first time.'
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
$('again').addEventListener('click', () => {
  if (page === 'update') {
    // The yes is given already.
    agreed = `true ${host}`
    return void update()
  }
  if (!installing) return begin()
  agreed = `${installing.old} ${installing.host}`
  $('failed').hidden = true
  $('progress-back').textContent = 'Cancel'
  installing.live = false
  installing.over = false
  // What was asked for, as it was: the form under it has not changed.
  void attempt(tried.text, tried.run)
})

// ── installing on a server ──

/** The install whose steps are shown. */
let installing = null
const installTitle = () => `${installing.old ? 'Updating' : 'Installing'} agentloft on ${installing.host}`
const MB = (n) => Math.round(n / 1e6)
function onInstalling(p) {
  if (p.step === 'begin') {
    installing = { ...p, live: true, over: false }
    const { host } = p
    setRows(p.steps, {
      download: { title: `Downloading it for ${p.kind}`, todo: '', done: '' },
      copy: { title: `Copying it to ${host}`, todo: '', done: '' },
      start: { title: p.old ? 'Restarting it there' : 'Starting it there', todo: '', done: '' },
      signin: { title: 'Signing this app in', todo: '', done: '' },
    })
    $('progress-title').textContent = installTitle()
    $('progress-note').textContent = ''
    $('progress-back').textContent = 'Cancel'
    $('progress-back').hidden = false
    return show('progress')
  }
  if (!installing) return
  if (p.step === 'end') return installed(p.wrong, p.stops)
  if (p.step === 'signin') sudoOver()
  const li = rows.get(p.step)
  if (!li) return
  setRow(p.step, p.state, p.state === 'busy' && p.of ? `${MB(p.got)} of ${MB(p.of)} MB${p.step === 'download' ? ', from GitHub' : ''}` : undefined)
  let bar = li.querySelector('progress')
  if (p.state === 'busy' && p.of) {
    if (!bar) {
      bar = document.createElement('progress')
      bar.setAttribute('aria-label', words[p.step].title)
      li.querySelector('.t').append(bar)
    }
    bar.max = p.of
    bar.value = p.got
  } else bar?.remove()
  if (p.state === 'done') $('said').textContent = `${words[p.step].title}: done`
}
/** It came to its end; without `w` the project's window is there. `stops`: for whom it ends at logout, or null. */
function installed(w, stops = null) {
  sudoOver()
  installing.over = true
  if (!w) {
    if (stops === null) return
    // A try again may find it finished there, with no steps of its own.
    for (const step of rows.keys()) setRow(step, 'done')
    $('stops-text').textContent = `${installing.host} stops agentloft and your agents when you disconnect. An administrator of ${installing.host} can change that, with:`
    $('stops').querySelector('code').textContent = `sudo loginctl enable-linger ${stops}`.trim()
    $('progress-title').textContent = `agentloft is on ${installing.host}`
    $('stops').hidden = false
    $('progress-back').hidden = true
    $('progress-open').hidden = false
    return $('progress-title').focus()
  }
  if (!w.step) {
    // Given up, or wrong before anything began.
    leaveInstall()
    if (!w.cancelled) wrong(w)
    return
  }
  rows.get(w.step)?.querySelector('progress')?.remove()
  setRow(w.step, 'failed', w.detail ?? '')
  $('failed-title').textContent = w.title ?? 'It did not work'
  $('failed-text').textContent = [w.text, w.command].filter(Boolean).join(' ')
  $('show-log').hidden = true
  $('failed').hidden = false
  $('progress-back').textContent = page === 'update' ? 'Close' : 'Back'
}
function leaveInstall() {
  if (page === 'update') return leaveUpdate()
  installing = null
  agreed = null
  tried = null
  show('connect')
}
$('progress-back').addEventListener('click', () => ((page === 'update' ? trying : !installing.over) ? void bridge.cancelConnect() : leaveInstall()))
$('progress-open').addEventListener('click', () => void bridge.close())
bridge?.onInstalling(onInstalling)
$('show-log').addEventListener('click', (e) => {
  const open = $('log').hidden
  $('log').hidden = !open
  e.currentTarget.setAttribute('aria-expanded', String(open))
  e.currentTarget.textContent = open ? 'Hide the log' : 'Show the log'
})

bridge?.onProgress(progress)
route()
