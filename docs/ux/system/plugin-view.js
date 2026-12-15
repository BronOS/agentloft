// Loaded by a plugin view (a sandboxed iframe). The host posts the resolved theme values ({ type: 'al-theme', kind,
// vars }); this sets them on :root, so the page's al.css components use the app's colours. In the app the daemon
// injects the first set into the page before it paints; in these mock-ups the parent posts them on load.
;(() => {
  addEventListener('message', (e) => {
    const m = e.data
    if (!m || m.type !== 'al-theme') return
    const root = document.documentElement
    for (const [k, v] of Object.entries(m.vars)) root.style.setProperty(`--al-${k}`, v)
    root.style.colorScheme = m.kind
    root.hidden = false
  })
  parent.postMessage({ type: 'al-ready' }, '*')
})()
