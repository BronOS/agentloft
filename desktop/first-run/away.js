// The "is not answering" page: what main says about the daemon, and the way to the list of daemons.

try {
  const said = JSON.parse(decodeURIComponent(location.hash.slice(1)))
  for (const id of ['name', 'why', 'origin']) document.getElementById(id).textContent = String(said[id] ?? '')
  document.title = `${said.name} — agentloft`
} catch {
  document.getElementById('name').textContent = 'The daemon'
}
document.getElementById('list').addEventListener('click', () => void window.agentloft?.appPage('daemons'))
