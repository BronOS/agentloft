// A page opened for a file: shows what `view.file` gives it. Only the public view module.
import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
const show = (id, value) => ($(id).textContent = String(value))
const why = (e) => `refused ${e?.code ?? e} ${e?.reason ?? ''}`.trim()

await view.ready
const { file } = view

let loads = 0
async function read() {
  const [text, bytes] = await Promise.allSettled([file.text(), file.bytes()])
  show('text', text.status === 'fulfilled' ? text.value : why(text.reason))
  show('bytes', bytes.status === 'fulfilled' ? bytes.value.length : why(bytes.reason))
  show('loads', ++loads)
}

show('host', view.host)
show('name', file.name)
show('line', file.line ?? 'none')
show('read-only', file.readOnly)
file.onLine((line) => show('line', line))
$('again').addEventListener('click', () => void read())
// Esc empties the search first; only then is it the window's.
view.onEscape(() => {
  if ($('search').value === '') return false
  $('search').value = ''
  return true
})
view.request({ t: 'opened', name: file.name }).then(
  (a) => show('heard', a.heard.name),
  (e) => show('heard', why(e)),
)
await read()
