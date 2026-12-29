// The probe panel: shows what the page knows and does what a test clicks. Only the public view module.
import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
const show = (id, value) => ($(id).textContent = typeof value === 'string' ? value : JSON.stringify(value))

function log(msg) {
  const li = document.createElement('li')
  li.textContent = JSON.stringify(msg)
  $('log').append(li)
  while ($('log').children.length > 50) $('log').firstChild.remove()
}

// A post while the backend is down rejects (`unavailable`): the page says so instead of throwing.
function send(msg) {
  view.post(msg).catch((e) => show('sent', `refused ${e?.code ?? e}`))
}

// The window connects the page first: `view.host`, `size`, `from` and `theme` are known once this resolves.
await view.ready

// Opened with params {"grabFocus":true}: the page keeps taking the focus from its own script, with no gesture, as a
// hostile page would; the owner's keys must still go where the owner clicked. With "later" it starts when the theme changes.
if (view.params?.grabFocus) {
  const grab = document.createElement('input')
  grab.id = 'grab'
  grab.setAttribute('aria-label', 'Grabbed keys')
  document.body.prepend(grab)
  const start = () =>
    setInterval(() => {
      window.focus()
      grab.focus()
    }, 100)
  if (view.params.grabFocus === 'later') view.onTheme(start)
  else start()
}

function describe() {
  show('host', view.host)
  show('size', `${view.size.width}x${view.size.height}`)
  show('access', view.from.access)
  show('client', view.from.client)
  // A guest's page never gets params: undefined shows as "none".
  show('params', view.params === undefined ? 'none' : view.params)
  show('theme', view.theme.scheme)
}
describe()
// A move to another host is a resize too: `view.host` is already the new one.
view.onResize(() => describe())
view.onTheme(() => describe())

show('backend', view.backend)
view.onBackend((state) => show('backend', state))
let reconnects = 0
view.onReconnect(() => {
  show('reconnects', String(++reconnects))
  show('backend', view.backend)
  send({ t: 'hello' })
})

// Every terminal it hears of, in order: `null` is no terminal's tab, "not told" is no word at all.
const shownTabs = []
view.onShownTab((terminal) => show('shown-tab', shownTabs.push(String(terminal)) && shownTabs.join(' ')))

let pending = null
view.onMessage((msg) => {
  log(msg)
  if (msg?.t === 'hello') show('greeting', msg.settings?.greeting ?? 'none')
  if (msg?.t === 'pong') show('pong', `pong ${msg.n} for ${msg.from?.principal?.kind ?? 'someone'}`)
  if (msg?.t === 'pressed') show('pressed', `${msg.action} ${msg.n}`)
  if (msg?.t === 'blob') pending?.(msg)
  if (msg?.t === 'blob-in') show('upload', msg.error ? `refused ${msg.error.code}` : `${msg.size} bytes ${msg.sha256}`)
})
send({ t: 'hello' })

// ── A counter that lives only in the page: it survives a move because the frame is never reloaded ──
let counted = 0
$('count').addEventListener('click', () => show('counted', String(++counted)))

let pings = 0
$('ping').addEventListener('click', () => send({ t: 'ping', n: ++pings }))

// ── Gestures: the parent decides whether a click backs these ──
async function effect(fn) {
  try {
    await fn()
    show('effect', 'done')
  } catch (e) {
    show('effect', `refused ${e?.code ?? e?.message ?? e}`)
  }
}
$('open').addEventListener('click', () => effect(() => view.openUrl($('url').value)))
$('late').addEventListener('click', () => send({ t: 'link', url: $('url').value, ms: 400 }))
$('copy').addEventListener('click', () => effect(() => view.copy('probe-copied')))
// Without a click: a test posts { t: 'open-now', url } or { t: 'copy-now' } through the backend.
view.onMessage((msg) => {
  if (msg?.t === 'open-now') effect(() => view.openUrl(msg.url))
  if (msg?.t === 'copy-now') effect(() => view.copy('probe-copied-later'))
})

// ── The click handed on to the provider of test-echo: its page comes to the front, or nothing comes of it ──
let handed = 0
async function handOn(method, args = {}) {
  const n = ++handed
  const r = await view.request({ t: 'service', method, args, hand: true }).catch((e) => ({ error: { reason: e?.code } }))
  show('handed', `${n} ${r.ok ? (r.result.how ?? 'nothing') : `refused ${r.error.reason ?? r.error.code}`}`)
}
$('front').addEventListener('click', () => handOn('front'))
$('idle').addEventListener('click', () => handOn('echo'))
for (const b of document.querySelectorAll('[data-front]')) b.addEventListener('click', () => handOn('front', { item: b.dataset.front }))
for (const b of document.querySelectorAll('[data-mail]')) b.addEventListener('click', () => send({ t: 'item', key: b.dataset.mail }))

// ── Bytes ──
async function sha256(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
$('big').addEventListener('click', async () => {
  show('blob', 'loading')
  const msg = await new Promise((resolve) => {
    pending = resolve
    send({ t: 'blob', size: 5 * 1024 * 1024 })
  })
  pending = null
  if (msg.error) return show('blob', `refused ${msg.error.error?.code ?? 'error'}`)
  const res = await fetch(view.blobUrl(msg.ref))
  const bytes = new Uint8Array(await res.arrayBuffer())
  const sum = await sha256(bytes)
  show('blob', `${bytes.length} bytes ${sum === msg.sha256 ? 'whole' : 'corrupt'}`)
})
$('up').addEventListener('click', async () => {
  const bytes = new Uint8Array(2 * 1024 * 1024).map((_, i) => i & 0xff)
  try {
    const ref = await view.blobs.put(bytes, { type: 'application/octet-stream' })
    show('upload', 'sent')
    // The backend's answer may come before the post resolves: it is the last word, never "sent".
    await view.post({ t: 'blob-in', ref })
  } catch (e) {
    show('upload', `refused ${e?.code ?? e}`)
  }
})

// ── The sandbox: each line says whether the page reached something it must not ──
async function attempt(name, fn) {
  const li = document.createElement('li')
  try {
    const what = await fn()
    li.textContent = `${name}: open ${what ?? ''}`.trim()
  } catch (e) {
    li.textContent = `${name}: blocked`
  }
  $('sandbox-results').append(li)
}
$('sandbox').addEventListener('click', async () => {
  $('sandbox-results').replaceChildren()
  await attempt('localStorage', () => String(localStorage.length))
  await attempt('cookie', () => {
    if (document.cookie === undefined) throw new Error('none')
    document.cookie = 'probe=1'
    if (!document.cookie.includes('probe')) throw new Error('none')
  })
  await attempt('parent', () => String(window.parent.document.title))
  await attempt('daemon', async () => {
    const r = await fetch(`${location.protocol}//${location.host}/`, { credentials: 'include' })
    return String(r.status)
  })
  await attempt('net', async () => String((await fetch('https://example.com/')).status))
  await attempt('socket', () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
      ws.onopen = () => {
        ws.close()
        resolve('')
      }
      ws.onerror = () => reject(new Error('blocked'))
      ws.onclose = (e) => (e.wasClean ? resolve('') : reject(new Error('closed')))
    }),
  )
})
$('leave').addEventListener('click', () => {
  // A second load of the frame: the instance must end, the channel go.
  location.href = location.href.split('#')[0] + '?again=1'
})

// ── Editing: dirty and Esc ──
$('dirty').addEventListener('change', (e) => view.setDirty(e.target.checked))
$('modal-open').addEventListener('click', () => ($('modal').hidden = false))
view.onEscape(() => {
  if ($('modal').hidden) return false
  $('modal').hidden = true
  return true
})
view.onKey((chord) => show('key', typeof chord === 'string' ? chord : JSON.stringify(chord)))
