// The sender panel: two "Send to agent" buttons, with the page's text and without (the backend's `onSendText` gives
// it). It shows, and tells the backend, what each call came to. Only the public view module.
import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
await view.ready

async function send(withText) {
  const to = $('to').value.trim()
  const options = {}
  if (withText) options.text = $('text').value
  if (to) options.to = Number(to)
  let result
  try {
    await view.sendToAgent(options)
    result = 'sent'
  } catch (e) {
    result = `rejected ${e?.code ?? e}`
  }
  $('result').textContent = result
  view.post({ t: 'result', result }).catch(() => {})
}

$('send').addEventListener('click', () => send(true))
$('send-backend').addEventListener('click', () => send(false))
