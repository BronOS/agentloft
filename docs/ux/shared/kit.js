// Shared behaviour for the screens: DOM helper, icons, status and agent marks, menus (popover + keys), dialogs,
// notices, toasts, and the review strip (not part of the app) with its scheme and theme switches.
// Classic script so the pages open from disk. Needs system/themes.js (in <head>) and shared/data.js.
;(() => {
  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'html') el.innerHTML = v
      else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv)
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
      else el.setAttribute(k, v === true ? '' : v)
    }
    for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k))
    return el
  }

  /** A web page's icon, and the network's in Settings. */
  const GLOBE = 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18'
  const P = {
    plus: 'M12 5v14M5 12h14',
    minus: 'M5 12h14',
    chev: 'M6 9l6 6 6-6',
    chevr: 'M9 6l6 6-6 6',
    chevl: 'M15 6l-6 6 6 6',
    close: 'M6 6l12 12M18 6L6 18',
    check: 'M5 12l5 5 9-10',
    split: 'M4 5h16v14H4zM12 5v14',
    group: 'M7 7h12v12H7zM4 4h12v0',
    stack: 'M8 8h12v12H8zM4 16V4h12',
    ungroup: 'M4 5h9v14H4zM13 12h8M18 9l3 3-3 3',
    term: 'M4 5h16v14H4zM7 10l3 2-3 2M12 15h4',
    files: 'M4 6a2 2 0 012-2h4l2 2h6a2 2 0 012 2v9a2 2 0 01-2 2H6a2 2 0 01-2-2z',
    search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4',
    gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM19 12l2-1-1-3-2 .2-1.3-1.3L17 5l-3-1-1 2h-2l-1-2-3 1 .2 2L5.9 7.2 4 7 3 10l2 1v2l-2 1 1 3 2-.2 1.3 1.3L7 21l3 1 1-2h2l1 2 3-1-.2-2 1.3-1.3 2 .3 1-3-2-1z',
    users: 'M9 11a3 3 0 100-6 3 3 0 000 6zM3 19c0-3 3-5 6-5s6 2 6 5M16 5a3 3 0 010 6M21 19c0-2.5-1.5-4.2-4-4.8',
    bubble: 'M5 5h14v10H10l-4 4v-4H5z',
    fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
    room: 'M4 6h16v10H8l-4 4zM8 10h8M8 13h5',
    git: 'M6 4v12M6 16a2 2 0 100 4 2 2 0 000-4zM18 6a2 2 0 100 4 2 2 0 000-4zM18 10c0 4-6 4-12 6',
    browser: GLOBE,
    bell: 'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20h4',
    panelL: 'M4 5h16v14H4zM9 5v14',
    panelR: 'M4 5h16v14H4zM15 5v14',
    panelB: 'M4 5h16v14H4zM4 14h16',
    dots: 'M6 12h.01M12 12h.01M18 12h.01',
    folder: 'M4 7a2 2 0 012-2h3l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2H6a2 2 0 01-2-2z',
    file: 'M7 4h7l4 4v12H7zM14 4v4h4',
    fileplus: 'M12 20H7V4h7l4 4v4M14 4v4h4M17 15v6M14 18h6',
    folderplus: 'M12 19H6a2 2 0 01-2-2V7a2 2 0 012-2h3l2 2h7a2 2 0 012 2v3M18 14v6M15 17h6',
    upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
    window: 'M4 6h16v13H4zM4 9h16',
    list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    puzzle: 'M10 4h4v3a2 2 0 104 0V4h2v6h-3a2 2 0 100 4h3v6h-6v-3a2 2 0 10-4 0v3H4v-6h3a2 2 0 100-4H4V4z',
    mail: 'M4 6h16v12H4zM4 7l8 6 8-6',
    mic: 'M12 4a3 3 0 00-3 3v5a3 3 0 006 0V7a3 3 0 00-3-3zM6 11a6 6 0 0012 0M12 17v3',
    spark: 'M12 3v5M12 16v5M3 12h5M16 12h5M5.6 5.6l3.6 3.6M14.8 14.8l3.6 3.6M18.4 5.6l-3.6 3.6M9.2 14.8l-3.6 3.6',
    bolt: 'M13 3L5 14h6l-1 7 8-11h-6z',
    calendar: 'M5 6h14v14H5zM5 10h14M9 4v4M15 4v4',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z',
    pen: 'M4 20l4-1 11-11-3-3L5 16zM14 6l3 3',
    palette: 'M12 4a8 8 0 100 16c1 0 1.5-.7 1.5-1.5S13 17 13 16s.7-1.5 1.5-1.5H17a3 3 0 003-3A8 8 0 0012 4zM8 11h.01M11 8h.01M15 8h.01',
    cpu: 'M8 8h8v8H8zM5 5h14v14H5zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3',
    sync: 'M4 12a8 8 0 0114-5l2 2M20 12a8 8 0 01-14 5l-2-2M20 4v5h-5M4 20v-5h5',
    lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3',
    shield: 'M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z',
    link: 'M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1',
    phone: 'M8 3h8v18H8zM11 18h2',
    server: 'M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01',
    key: 'M15 4a5 5 0 00-4.6 7L4 17.4V20h3v-2h2v-2h2l1.4-1.4A5 5 0 1015 4zM16 8h.01',
    back: 'M19 12H5M11 6l-6 6 6 6',
    external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
    refresh: 'M20 11a8 8 0 10-2 5.3M20 5v6h-6',
    warn: 'M12 4l9 16H3zM12 10v4M12 17h.01',
    info: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 11v6M12 7.5h.01',
    play: 'M7 5l12 7-12 7z',
    trash: 'M5 7h14M9 7V4h6v3M6 7l1 13h10l1-13',
    grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
    globe: GLOBE,
    keyboard: 'M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M7 14h10',
    power: 'M12 3v8M7 6a7 7 0 1010 0',
    download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
    star: 'M12 4l2.5 5 5.5.8-4 3.9 1 5.5-5-2.7-5 2.7 1-5.5-4-3.9 5.5-.8z',
    send: 'M4 12l16-8-6 16-2-7z',
    note: 'M5 4h14v12l-4 4H5zM15 16v4M15 16h4',
    pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7'
  }
  function icon(n, label) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'al-i')
    svg.setAttribute('viewBox', '0 0 24 24')
    if (label) {
      svg.setAttribute('role', 'img')
      svg.setAttribute('aria-label', label)
    } else svg.setAttribute('aria-hidden', 'true')
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', P[n] || P.dots)
    svg.append(p)
    return svg
  }

  const M = window.MOCK
  const STATUS_WORDS = { waiting: 'waiting for you', busy: 'working', 'needs-you': 'needs you', exited: 'exited', starting: 'starting', unknown: 'unknown: its adapter is down' }
  const status = (s) => h('span', { class: 'al-st', 'data-st': s, role: 'img', 'aria-label': STATUS_WORDS[s], title: STATUS_WORDS[s] })
  const agentMark = (kind) => h('span', { class: 'al-am', 'data-kind': kind, 'aria-hidden': 'true' }, (M.agents[kind] || { glyph: '•' }).glyph)
  const projectVar = (p) => `var(--al-project-${p.color})`

  // ── Menus ──
  const hasAnchor = CSS.supports('position-area: block-end')
  const hasInvoker = 'command' in HTMLButtonElement.prototype
  let anchorN = 0
  const items = (menu) => [...menu.querySelectorAll('.al-mi:not([disabled])')].filter((i) => i.closest('.al-menu') === menu)

  function wireMenu(trigger, menu) {
    const name = `--m${++anchorN}`
    trigger.style.setProperty('anchor-name', name)
    menu.style.setProperty('position-anchor', name)
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    menu._trigger = trigger
    if (hasInvoker) {
      trigger.setAttribute('commandfor', menu.id)
      trigger.setAttribute('command', 'toggle-popover')
    } else trigger.addEventListener('click', () => (menu.matches(':popover-open') ? menu.hidePopover() : menu.showPopover()))
    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') menu._kb = true
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        menu._kb = true
        if (!menu.matches(':popover-open')) trigger.click()
        else items(menu)[0]?.focus()
      }
    })
    menu.addEventListener('toggle', (e) => {
      const open = e.newState === 'open'
      trigger.setAttribute('aria-expanded', String(open))
      if (open && !hasAnchor) place(trigger, menu)
      if (open && menu._kb) items(menu)[0]?.focus()
      menu._kb = false
    })
  }
  function place(trigger, menu) {
    const r = trigger.getBoundingClientRect()
    const m = menu.getBoundingClientRect()
    const pl = menu.dataset.place
    let left = pl === 'right' ? r.right + 8 : pl === 'end' ? r.right - m.width : r.left
    let top = pl === 'right' ? r.top : pl === 'up' ? r.top - m.height - 6 : r.bottom + 6
    left = Math.max(8, Math.min(left, innerWidth - m.width - 8))
    top = Math.max(8, Math.min(top, innerHeight - m.height - 8))
    Object.assign(menu.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
  }
  function makeMenu(id, label, kids, place) {
    const menu = h('div', { id, class: 'al-menu', popover: 'auto', role: 'menu', 'aria-label': label, 'data-place': place }, kids)
    menu.addEventListener('keydown', (e) => {
      const list = items(menu)
      const at = list.indexOf(document.activeElement)
      let next = null
      if (e.key === 'ArrowDown') next = (at + 1) % list.length
      else if (e.key === 'ArrowUp') next = (at - 1 + list.length) % list.length
      else if (e.key === 'Home') next = 0
      else if (e.key === 'End') next = list.length - 1
      else if (e.key === 'Tab') menu.hidePopover()
      if (next != null) {
        e.preventDefault()
        list[next].focus()
      }
    })
    menu.addEventListener('pointermove', (e) => {
      const it = e.target.closest('.al-mi')
      if (it && document.activeElement !== it) it.focus({ preventScroll: true })
    })
    menu.addEventListener('click', (e) => {
      const it = e.target.closest('.al-mi')
      if (it && !it.hasAttribute('aria-haspopup') && !it.dataset.keep) {
        menu.hidePopover()
        menu._trigger?.focus({ focusVisible: false })
      }
    })
    return menu
  }
  const mi = (attrs, ...kids) => h('button', { type: 'button', class: 'al-mi', role: 'menuitem', tabindex: '-1', ...attrs }, kids)

  // ── Dialogs: native <dialog> with showModal(). ──
  function dialog({ id, title, body, foot, wide, onclose }) {
    const tid = `${id}-t`
    const d = h(
      'dialog',
      { id, class: 'al-dialog', 'aria-labelledby': tid, closedby: 'any', style: wide ? { width: `min(${wide}px, calc(100vw - 32px))` } : null },
      h('div', { class: 'al-dialog-head' }, h('h1', { id: tid }, title), h('button', { class: 'al-ghost al-icon al-close', 'aria-label': 'Close', onclick: () => d.close() }, icon('close'))),
      h('div', { class: 'al-dialog-body' }, body),
      foot ? h('div', { class: 'al-dialog-foot' }, foot) : null
    )
    if (onclose) d.addEventListener('close', onclose)
    document.body.append(d)
    return d
  }

  // ── Notice: what, why, the way out ──
  function notice({ tone = 'info', ic, title, text, actions = [] }) {
    return h(
      'div',
      { class: 'al-notice', 'data-tone': tone, role: tone === 'error' || tone === 'warn' ? 'alert' : 'status' },
      icon(ic || { warn: 'warn', error: 'warn', ok: 'check', off: 'power', info: 'info' }[tone]),
      h(
        'div',
        { class: 'al-notice-text' },
        h('b', {}, title),
        text ? h('span', {}, text) : null,
        actions.length ? h('div', { class: 'al-notice-actions' }, actions.map((a) => h('button', { class: `al-small${a.primary ? ' al-primary' : ''}${a.ghost ? ' al-ghost' : ''}`, onclick: a.onclick }, a.label))) : null
      )
    )
  }

  // ── Toast (role=status, bottom centre) ──
  let toastBox
  function toast(text, actions = [], ms = 4200) {
    if (!toastBox) {
      toastBox = h('div', { role: 'status', 'aria-live': 'polite', style: { position: 'fixed', left: '50%', bottom: '24px', translate: '-50% 0', zIndex: 50, display: 'grid', gap: '8px' } })
      document.body.append(toastBox)
    }
    const t = h('div', { class: 'al-toast' }, icon('check'), h('span', {}, text), actions.map((a) => h('button', { class: 'al-small', onclick: () => { a.onclick?.(); t.remove() } }, a.label)))
    toastBox.append(t)
    setTimeout(() => t.remove(), ms)
  }

  // ── Review strip: not part of the app ──
  function reviewStrip({ page, note, extra, base = '..' }) {
    // A page drawn inside another (desktop.html puts a window behind a system dialog) shows no strip of its own.
    if (window.top !== window) { document.documentElement.style.setProperty('--review-h', '0px'); return h('div', { hidden: true }) }
    const T = window.ALTheme
    const seg = (name, opts, now, onchange) =>
      h(
        'fieldset',
        { class: 'rv-seg', onchange: (e) => onchange(e.target.value) },
        h('legend', { class: 'al-sr' }, name),
        opts.map(([v, l]) => h('label', {}, h('input', { type: 'radio', name, value: v, checked: v === now }), l))
      )
    return h(
      'div',
      { class: 'review', role: 'region', 'aria-label': 'Review controls (not part of the app)' },
      h('a', { class: 'rv-home', href: `${base}/index.html` }, '← agentloft UX'),
      h('b', {}, page),
      h('span', { class: 'rv-note' }, note || ''),
      extra || null,
      seg('Theme', [['hearth', 'Hearth'], ['sage', 'Ink and sage']], T.state.theme, (v) => T.setTheme(v)),
      seg('Scheme', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], T.state.scheme, (v) => T.setScheme(v))
    )
  }

  // Carry flow state between pages in the URL.
  const params = new URLSearchParams(location.search)
  const go = (url) => (location.href = url)

  window.UI = { h, icon, status, agentMark, projectVar, wireMenu, makeMenu, mi, dialog, notice, toast, reviewStrip, params, go, M, STATUS_WORDS }
})()
