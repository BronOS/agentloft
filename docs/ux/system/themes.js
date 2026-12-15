// agentloft themes, as data. A theme is colour only (the daemon validates every value as a colour, as v1 did) and
// comes as a pair, light and dark; "System" picks one of the pair. Each name below becomes a CSS variable --al-<name>
// on the app's :root and, resolved to plain values, on every plugin view's :root (a plugin page never sees
// light-dark(): Safari ignores the parent's scheme inside iframes). term-* is the terminal palette.
// Hearth is the default (decision D-1); Ink and sage ships as the second built-in; plugins add more.
// Classic script, loaded in <head> before any CSS paints, so there is no flash of the wrong scheme.
;(() => {
  const THEMES = {
  hearth: {
    name: 'Hearth',
    light: {
      'bg': '#faf8f6',
      'bg-bar': '#f2eeea',
      'bg-menu': '#ffffff',
      'surface-1': '#ffffff',
      'surface-2': '#ffffff',
      'surface-3': '#f3efeb',
      'fg': '#2a2523',
      'fg-muted': '#5e5650',
      'fg-subtle': '#6f665f',
      'border': '#e4ded8',
      'border-strong': '#d2c9c1',
      'accent': '#b5562f',
      'accent-hover': '#a14b28',
      'accent-fg': '#ffffff',
      'accent-soft': 'rgb(196 99 63 / 0.11)',
      'focus': '#b5562f',
      'shadow': 'rgb(60 40 30 / 0.14)',
      'status-starting': '#7a7a7a',
      'status-busy': '#2472c8',
      'status-waiting': '#0b7d47',
      'status-needs-you': '#a86f00',
      'status-exited': '#cd3131',
      'status-unknown': '#7a7a7a',
      'project-red': '#d23a32',
      'project-orange': '#d0701a',
      'project-yellow': '#b08a00',
      'project-green': '#2b9446',
      'project-teal': '#11898a',
      'project-blue': '#2a6bd6',
      'project-purple': '#8549d0',
      'project-grey': '#857c75',
      'term-bg': '#ffffff',
      'term-fg': '#222222',
      'term-dim': '#6e6e6e',
      'term-green': '#00805a',
      'term-red': '#cd3131',
      'term-blue': '#0451a5',
      'term-yellow': '#8a6d00'
    },
    dark: {
      'bg': '#1a1817',
      'bg-bar': '#211f1d',
      'bg-menu': '#2a2725',
      'surface-1': '#211f1d',
      'surface-2': '#2a2725',
      'surface-3': '#33302d',
      'fg': '#ece6e1',
      'fg-muted': '#aaa29c',
      'fg-subtle': '#a0978f',
      'border': '#2e2a27',
      'border-strong': '#3e3935',
      'accent': '#d97757',
      'accent-hover': '#e5896b',
      'accent-fg': '#1c1411',
      'accent-soft': 'rgb(217 119 87 / 0.16)',
      'focus': '#e08a6c',
      'shadow': 'rgb(0 0 0 / 0.5)',
      'status-starting': '#8f8f8f',
      'status-busy': '#4b9bf0',
      'status-waiting': '#23d18b',
      'status-needs-you': '#f5a623',
      'status-exited': '#f14c4c',
      'status-unknown': '#8f8f8f',
      'project-red': '#f0625b',
      'project-orange': '#f0974a',
      'project-yellow': '#e6c24a',
      'project-green': '#5ec26e',
      'project-teal': '#45c0bb',
      'project-blue': '#5b9df5',
      'project-purple': '#b484f2',
      'project-grey': '#9b948e',
      'term-bg': '#0f0e0d',
      'term-fg': '#dddddd',
      'term-dim': '#8a8580',
      'term-green': '#23d18b',
      'term-red': '#f14c4c',
      'term-blue': '#3b8eea',
      'term-yellow': '#e5c07b'
    }
  },
  sage: {
    name: 'Ink and sage',
    light: {
      'bg': '#fbfaf7',
      'bg-bar': '#ecebe5',
      'bg-menu': '#ffffff',
      'surface-1': '#ffffff',
      'surface-2': '#ffffff',
      'surface-3': '#f1efe9',
      'fg': '#1f2421',
      'fg-muted': '#525954',
      'fg-subtle': '#646b66',
      'border': '#e2e0d8',
      'border-strong': '#cfccc2',
      'accent': '#2d7a5c',
      'accent-hover': '#24664c',
      'accent-fg': '#ffffff',
      'accent-soft': 'rgb(45 122 92 / 0.11)',
      'focus': '#2d7a5c',
      'shadow': 'rgb(30 40 30 / 0.12)',
      'status-starting': '#737a75',
      'status-busy': '#2268c9',
      'status-waiting': '#167a48',
      'status-needs-you': '#a35f00',
      'status-exited': '#c3343b',
      'status-unknown': '#737a75',
      'project-red': '#c9383e',
      'project-orange': '#c4651d',
      'project-yellow': '#a07f00',
      'project-green': '#1f8550',
      'project-teal': '#0f817f',
      'project-blue': '#2c64cb',
      'project-purple': '#7650c9',
      'project-grey': '#767d78',
      'term-bg': '#ffffff',
      'term-fg': '#1f2421',
      'term-dim': '#666d68',
      'term-green': '#13784a',
      'term-red': '#c0333a',
      'term-blue': '#2459c2',
      'term-yellow': '#876800'
    },
    dark: {
      'bg': '#1a1d1b',
      'bg-bar': '#121413',
      'bg-menu': '#222624',
      'surface-1': '#1a1d1b',
      'surface-2': '#232725',
      'surface-3': '#2b302d',
      'fg': '#e8ebe7',
      'fg-muted': '#a6aea8',
      'fg-subtle': '#959e97',
      'border': '#2a2f2c',
      'border-strong': '#3a403c',
      'accent': '#7cc4a4',
      'accent-hover': '#92d3b6',
      'accent-fg': '#0d1a14',
      'accent-soft': 'rgb(124 196 164 / 0.15)',
      'focus': '#7cc4a4',
      'shadow': 'rgb(0 0 0 / 0.5)',
      'status-starting': '#8d968f',
      'status-busy': '#62a6ff',
      'status-waiting': '#47cf8c',
      'status-needs-you': '#f3aa3c',
      'status-exited': '#ef6269',
      'status-unknown': '#8d968f',
      'project-red': '#ef6269',
      'project-orange': '#f0984d',
      'project-yellow': '#e0c15c',
      'project-green': '#52cc8d',
      'project-teal': '#4dc3bf',
      'project-blue': '#66a5ff',
      'project-purple': '#b396ff',
      'project-grey': '#9aa29c',
      'term-bg': '#0e100f',
      'term-fg': '#dde2de',
      'term-dim': '#808a83',
      'term-green': '#52d194',
      'term-red': '#f06b71',
      'term-blue': '#7caaff',
      'term-yellow': '#e4c56c'
    }
  }
  }

  const q = new URLSearchParams(location.search)
  const read = (k) => { try { return localStorage.getItem(k) } catch { return null } }
  const write = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch {} }
  const media = matchMedia('(prefers-color-scheme: dark)')
  const state = {
    scheme: ['light', 'dark'].includes(q.get('scheme')) ? q.get('scheme') : read('al-scheme') || 'system',
    theme: THEMES[q.get('theme')] ? q.get('theme') : THEMES[read('al-theme')] ? read('al-theme') : 'hearth'
  }

  const resolved = () => (state.scheme === 'system' ? (media.matches ? 'dark' : 'light') : state.scheme)
  const vars = () => THEMES[state.theme][resolved()]

  function apply() {
    const root = document.documentElement
    const kind = resolved()
    for (const [k, v] of Object.entries(vars())) root.style.setProperty(`--al-${k}`, v)
    root.style.colorScheme = kind
    root.dataset.scheme = kind
    root.dataset.theme = state.theme
    // Plugin views (iframes) get the resolved values: what the daemon injects into a sandboxed view.
    for (const f of document.querySelectorAll('iframe[data-plugin-view]')) post(f)
    for (const fn of listeners) fn(state)
  }
  function post(frame) {
    try { frame.contentWindow?.postMessage({ type: 'al-theme', kind: resolved(), vars: vars() }, '*') } catch {}
  }
  const listeners = []

  // A plugin view that starts asks for the colours (the mock-up's stand-in for the daemon injecting them).
  addEventListener('message', (e) => {
    if (e.data?.type === 'al-ready' && e.source) e.source.postMessage({ type: 'al-theme', kind: resolved(), vars: vars() }, '*')
  })
  media.addEventListener('change', () => state.scheme === 'system' && apply())
  addEventListener('storage', (e) => {
    if (e.key === 'al-scheme') state.scheme = e.newValue || 'system'
    else if (e.key === 'al-theme') state.theme = THEMES[e.newValue] ? e.newValue : 'hearth'
    else return
    apply()
  })

  window.ALTheme = {
    THEMES,
    state,
    resolved,
    vars,
    post,
    onChange: (fn) => listeners.push(fn),
    setScheme(v) { state.scheme = v; write('al-scheme', v === 'system' ? null : v); apply() },
    setTheme(v) { state.theme = v; write('al-theme', v === 'hearth' ? null : v); apply() },
    apply
  }
  apply()
})()
