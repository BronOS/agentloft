// The Latest reply page: asks its backend for the reply of the terminal its view was opened for, draws it, copies it.
// A newer reply is offered with a line, never drawn under the person's eyes.
import { view } from '/sdk/1/view.js'
import { draw, toMarkdown } from './draw.js'
import { parse } from './markdown.js'
import { isNewer } from './newer.js'

const $ = (id) => document.getElementById(id)
const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
let shown = null

function render(r) {
  shown = r.markdown === null ? null : r
  const out = $('reply')
  if (!shown) {
    const p = document.createElement('p')
    p.className = 'empty'
    p.textContent = `${r.label ?? 'This agent'} has no reply to show yet.`
    out.replaceChildren(p)
    $('when').textContent = 'No reply yet'
  } else {
    out.replaceChildren(...draw(document, parse(shown.markdown)))
    $('when').textContent = `The reply of ${time(shown.at)}`
  }
  $('copy').disabled = !shown
  document.querySelector('.newer').hidden = true
}

async function load() {
  try {
    render(await view.request({ get: true }))
  } catch (e) {
    $('when').textContent = `Can’t read the reply: ${e?.message ?? e}`
  }
}

await view.ready
await load()
view.onReconnect(() => void load())
view.onMessage((m) => {
  if (!isNewer(m?.newer, shown)) return
  $('newer-when').textContent = `A newer reply came at ${time(m.newer.at)}`
  document.querySelector('.newer').hidden = false
})
$('newer').addEventListener('click', () => void load())
// Copy says what happened on itself for a moment, then reads as before.
let copyTimer = 0
function said(words) {
  const b = $('copy')
  b.textContent = words
  clearTimeout(copyTimer)
  copyTimer = setTimeout(() => (b.textContent = 'Copy as Markdown'), 1500)
}
$('copy').addEventListener('click', () => {
  if (shown) view.copy(toMarkdown(shown)).then(() => said('Copied'), () => said('Could not copy'))
})
