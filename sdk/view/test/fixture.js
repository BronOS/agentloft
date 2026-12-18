// The fixture's script. Messages from the backend:
//   { echo: x }        → posts { echoed: x } back
//   { request: x }     → view.request(x), logs "answer <json>" or "error <code>"
//   { dirty: bool }    → view.setDirty(bool)
//   { eatEsc: bool }   → Esc handled by the page (true) or passed on (false)
//   { open: url }      → view.openUrl(url), logs "opened" or "error <code>"
//   { copy: text }     → view.copy(text), logs "copied" or "error <code>"
// The body's data attributes: ready, host, width, height, access, backend, theme, scheme, params ("none" for a guest).

import { view } from '/sdk/1/view.js'

const log = (line) => {
  document.getElementById('log').textContent += line + '\n'
}
const body = document.body.dataset
let eatEsc = false

await view.ready
const show = () => {
  body.host = view.host
  body.width = String(view.size.width)
  body.height = String(view.size.height)
  body.backend = view.backend
  body.theme = view.theme.name
  body.scheme = view.theme.scheme
}
show()
body.access = view.from.access
body.params = view.params === undefined ? 'none' : JSON.stringify(view.params)
body.ready = 'yes'
log('ready')

view.onResize(show)
view.onTheme(show)
view.onBackend((state) => {
  show()
  log(`backend ${state}`)
})
view.onReconnect(() => log('reconnect'))
view.onKey((chord) => log(`key ${chord.code}`))
view.onEscape(() => {
  log(`esc ${eatEsc ? 'handled' : 'passed'}`)
  return eatEsc
})

const outcome = (p, ok) =>
  p.then(
    (v) => log(ok(v)),
    (e) => log(`error ${e.code ?? e.message}`),
  )

view.onMessage((m) => {
  if (m === null || typeof m !== 'object') return log(`message ${JSON.stringify(m)}`)
  if ('echo' in m) return void view.post({ echoed: m.echo })
  if ('request' in m) return void outcome(view.request(m.request), (v) => `answer ${JSON.stringify(v)}`)
  if ('dirty' in m) return view.setDirty(Boolean(m.dirty))
  if ('eatEsc' in m) return void (eatEsc = Boolean(m.eatEsc))
  if ('open' in m) return void outcome(view.openUrl(m.open), () => 'opened')
  if ('copy' in m) return void outcome(view.copy(m.copy), () => 'copied')
  log(`message ${JSON.stringify(m)}`)
})
