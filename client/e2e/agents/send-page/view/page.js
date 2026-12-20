// Two "Send to agent" buttons, with the page's text and without; shows what each call came to.
import { view } from '/sdk/1/view.js'

const $ = (id) => document.getElementById(id)
await view.ready

async function send(options) {
  $('result').textContent = 'asking'
  try {
    await view.sendToAgent(options)
    $('result').textContent = 'sent'
  } catch (e) {
    $('result').textContent = `rejected ${e?.code ?? e}`
  }
}
$('send').addEventListener('click', () => send({ text: 'hello from the page' }))
$('send-backend').addEventListener('click', () => send({}))
