// An author's page, type-checked against a release's view.d.ts alone (releases.test.ts).

import { AgentloftError, view, type Json } from '/sdk/1/view.js'

await view.ready
const params: Json | undefined = view.params
document.title = `${view.host} ${view.size.width}x${view.size.height} ${view.from.access} ${String(params)}`
view.onMessage((m) => console.log(m))
view.onEscape(() => document.querySelector('dialog[open]') !== null)
view.onKey((chord) => console.log(chord.code))
view.onTheme((t) => document.body.style.setProperty('color', t.colors.fg))
view.onReconnect(() => void view.post({ hello: true }))
try {
  const answer = await view.request({ q: 'state' }, { timeoutMs: 5000 })
  console.log(answer)
  const ref = await view.blobs.put(new Uint8Array([1]), { type: 'application/octet-stream' })
  const img = document.createElement('img')
  img.src = view.blobUrl(ref)
  await view.openUrl('https://example.com/')
} catch (e) {
  if (AgentloftError.is(e) && e.code === 'limited') console.log(e.retryMs)
}
