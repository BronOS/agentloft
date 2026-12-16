// Runs before the stylesheets paint: puts the last theme and scheme this browser used on <html>, so the first frame
// is already in the right colours. A classic script with no imports (CSP: scripts from files only). The app rewrites
// these keys whenever the owner's settings (or, for a guest, this browser's own choice) change.
;(function () {
  var root = document.documentElement
  try {
    var theme = localStorage.getItem('agentloft.theme')
    var scheme = localStorage.getItem('agentloft.scheme')
    if (theme && /^[a-z][a-z0-9-]*$/.test(theme)) root.setAttribute('data-theme', theme)
    if (scheme === 'light' || scheme === 'dark') root.setAttribute('data-scheme', scheme)
  } catch (e) {
    // Storage blocked: the defaults (the first theme, following the system) apply.
  }
})()
