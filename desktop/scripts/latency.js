// Key-to-paint timing for one window, added by scripts/machine.mjs with Playwright's addInitScript (never shipped).
// One key in flight at a time into `cat`: t0 the keydown's timeStamp, tKeydown when the capture listener ran, tSend
// when the page sent `terminal.input`, tFrame when the binary frame holding the key's echo arrived, tParsed a task
// later (xterm.js writes in a task), t1 the next animation frame after that (xterm.js paints in one). The page cannot
// see pixels: t1 misses the compositor and the display. A key whose data, echo or paint never came within the
// timeout is kept as missed, never dropped. `window.agentloftLatency.run()` is what scripts/stats.mjs reads.
;(() => {
  const TIMEOUT_MS = 1000
  const samples = []
  let live = null
  let n = 0

  const finish = (reason) => {
    if (!live) return
    if (live.t1 === null) live.missed = reason ?? (live.tSend === null ? 'no-data' : live.tFrame === null ? 'no-echo' : 'no-render')
    live = null
  }

  addEventListener(
    'keydown',
    (e) => {
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      finish()
      const s = { i: n++, key: e.key, trusted: e.isTrusted, t0: e.timeStamp, tKeydown: performance.now(), tSend: null, tFrame: null, tParsed: null, t1: null, latency: null, missed: null }
      samples.push(s)
      live = s
      setTimeout(() => live === s && finish(), TIMEOUT_MS)
    },
    { capture: true },
  )

  const Native = WebSocket
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args)
      // Added before the client's own listener: it sees the frame first.
      this.addEventListener('message', (ev) => {
        const s = live
        if (!s || s.tSend === null || s.tFrame !== null || typeof ev.data === 'string') return
        const bytes = new Uint8Array(ev.data)
        if (!bytes.includes(s.key.charCodeAt(0))) return
        s.tFrame = performance.now()
        setTimeout(() => {
          s.tParsed = performance.now()
          requestAnimationFrame(() => {
            if (s.missed) return
            s.t1 = performance.now()
            s.latency = Math.round((s.t1 - s.t0) * 100) / 100
            if (live === s) live = null
          })
        })
      })
    }
    send(data) {
      if (live && live.tSend === null && typeof data === 'string' && data.includes('"terminal.input"')) live.tSend = performance.now()
      return super.send(data)
    }
  }

  window.agentloftLatency = {
    run: () => ({
      renderer: 'xterm.js',
      transport: 'websocket',
      synthetic: samples.some((s) => !s.trusted),
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus(),
      samples,
    }),
  }
})()
