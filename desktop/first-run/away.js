// The page of a window whose daemon is away: what main says about it, and the way on. Main changes the part after # when
// something changes, and loads the window's own page again once it can.

const $ = (id) => document.getElementById(id)
const GO_ON = 'Your terminals and agents go on there.'
const BACK = 'Trying again every few seconds. The window comes back by itself.'
const SAYS = {
  away: (name) => ({ title: `${name} is not answering`, next: BACK }),
  connecting: (name) => ({ title: `Connecting to ${name}…`, next: '' }),
  lost: (name) => ({ title: `The connection to ${name} was lost`, next: `${GO_ON} ${BACK}` }),
  asks: (name) => ({ title: `${name} needs you to sign in again`, next: `${GO_ON} ssh has a question before it connects.` }),
}
function draw() {
  let said = {}
  try {
    said = JSON.parse(decodeURIComponent(location.hash.slice(1)))
  } catch {
    // Without words from main: that it is away.
  }
  const name = String(said.name ?? 'The daemon')
  const state = Object.hasOwn(SAYS, said.state) ? said.state : 'away'
  const { title, next } = SAYS[state](name)
  $('title').textContent = title
  $('address').textContent = String(said.address ?? '')
  $('why').textContent = String(said.why ?? '')
  $('why').hidden = !said.why
  $('next').textContent = state === 'asks' && said.why ? GO_ON : next
  $('again').hidden = state !== 'asks'
  document.title = `${name} — agentloft`
}
addEventListener('hashchange', draw)
draw()
$('again').addEventListener('click', () => void window.agentloft?.appPage('reconnect'))
$('list').addEventListener('click', () => void window.agentloft?.appPage('daemons'))
