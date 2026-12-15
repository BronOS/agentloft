// Shared behaviour for the direction pages: DOM helpers, icons, menus (popover + keyboard), the review strip with
// its light/dark switch, and builders for the parts every direction fills from window.MOCK.
// Classic script (not a module) so the pages open from disk.
;(() => {
  const M = window.MOCK

  // ── DOM helper ──
  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'html') el.innerHTML = v
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
      else el.setAttribute(k, v === true ? '' : v)
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k))
    return el
  }

  // ── Icons (24 grid, stroke) ──
  const P = {
    plus: 'M12 5v14M5 12h14',
    chev: 'M6 9l6 6 6-6',
    chevr: 'M9 6l6 6-6 6',
    close: 'M6 6l12 12M18 6L6 18',
    split: 'M4 5h16v14H4zM12 5v14',
    group: 'M7 7h12v12H7zM4 4h12',
    term: 'M4 5h16v14H4zM7 10l3 2-3 2M12 15h4',
    files: 'M4 6a2 2 0 012-2h4l2 2h6a2 2 0 012 2v9a2 2 0 01-2 2H6a2 2 0 01-2-2z',
    search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4',
    gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM19 12l2-1-1-3-2 .2-1.3-1.3L17 5l-3-1-1 2h-2l-1-2-3 1 .2 2L5.9 7.2 4 7 3 10l2 1v2l-2 1 1 3 2-.2 1.3 1.3L7 21l3 1 1-2h2l1 2 3-1-.2-2 1.3-1.3 2 .3 1-3-2-1z',
    users: 'M9 11a3 3 0 100-6 3 3 0 000 6zM3 19c0-3 3-5 6-5s6 2 6 5M16 5a3 3 0 010 6M21 19c0-2.5-1.5-4.2-4-4.8',
    bubble: 'M5 5h14v10H10l-4 4v-4H5z',
    fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
    room: 'M4 6h16v10H8l-4 4zM8 10h8M8 13h5',
    git: 'M6 4v12M6 16a2 2 0 100 4 2 2 0 000-4zM18 6a2 2 0 100 4 2 2 0 000-4zM18 10c0 4-6 4-12 6',
    browser: 'M4 5h16v14H4zM4 9h16M7 7h.01M10 7h.01',
    bell: 'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20h4',
    panelL: 'M4 5h16v14H4zM9 5v14',
    panelR: 'M4 5h16v14H4zM15 5v14',
    panelB: 'M4 5h16v14H4zM4 14h16',
    dots: 'M6 12h.01M12 12h.01M18 12h.01',
    folder: 'M4 7a2 2 0 012-2h3l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2H6a2 2 0 01-2-2z',
    file: 'M7 4h7l4 4v12H7zM14 4v4h4',
    window: 'M4 6h16v13H4zM4 9h16',
    list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    puzzle: 'M10 4h4v3a2 2 0 104 0V4h2v6h-3a2 2 0 100 4h3v6h-6v-3a2 2 0 10-4 0v3H4v-6h3a2 2 0 100-4H4V4z',
    sidebar: 'M4 5h16v14H4zM9 5v14M6 8h1M6 11h1'
  }
  const icon = (n, label) =>
    h('span', {
      class: 'ic',
      'aria-hidden': label ? null : 'true',
      html: `<svg class="i" viewBox="0 0 24 24"${label ? ` role="img" aria-label="${label}"` : ''}><path d="${P[n]}"/></svg>`
    }).firstChild

  const status = (s) => h('span', { class: `st st-${s}`, role: 'img', 'aria-label': s.replace('-', ' '), title: s })
  const agentMark = (kind) => h('span', { class: 'am', 'data-kind': kind, 'aria-hidden': 'true' }, M.agents[kind].glyph)
  const projectVar = (p) => `var(--al-project-${p.color})`

  // ── Menus: popover="auto", opened by an invoker button; roles and arrow keys set here ──
  const hasAnchor = CSS.supports('position-area: block-end')
  const hasInvoker = 'command' in HTMLButtonElement.prototype
  let anchorN = 0

  function wireMenu(trigger, menu) {
    const name = `--m${++anchorN}`
    trigger.style.setProperty('anchor-name', name)
    menu.style.setProperty('position-anchor', name)
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    menu.setAttribute('role', 'menu')
    menu._trigger = trigger
    if (hasInvoker) {
      trigger.setAttribute('commandfor', menu.id)
      trigger.setAttribute('command', 'toggle-popover')
    } else {
      trigger.addEventListener('click', () => (menu.matches(':popover-open') ? menu.hidePopover() : menu.showPopover()))
    }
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
      // Per menu: opening one popover="auto" menu closes another, whose toggle must not clear this one's flag.
      if (open && menu._kb) items(menu)[0]?.focus()
      menu._kb = false
    })
  }

  // Fallback placement where CSS anchor positioning is missing.
  function place(trigger, menu) {
    const r = trigger.getBoundingClientRect()
    const m = menu.getBoundingClientRect()
    const right = menu.dataset.place === 'right'
    let left = right ? r.right + 8 : menu.dataset.place === 'end' ? r.right - m.width : r.left
    let top = right ? r.top : r.bottom + 6
    left = Math.max(8, Math.min(left, innerWidth - m.width - 8))
    if (top + m.height > innerHeight - 8) top = Math.max(8, (right ? innerHeight : r.top) - m.height - 8)
    Object.assign(menu.style, { position: 'fixed', inset: 'auto', margin: '0', left: `${left}px`, top: `${top}px` })
  }

  const items = (menu) => [...menu.querySelectorAll('.mi:not([disabled])')]

  function menuKeys(menu) {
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
      const it = e.target.closest('.mi')
      if (it && document.activeElement !== it) it.focus({ preventScroll: true })
    })
    menu.addEventListener('click', (e) => {
      const it = e.target.closest('.mi')
      if (it && !it.hasAttribute('aria-haspopup')) {
        menu.hidePopover()
        menu._trigger?.focus({ focusVisible: false })
      }
    })
  }

  function makeMenu(id, label, kids, place) {
    const menu = h('div', { id, class: 'menu', popover: 'auto', 'aria-label': label, 'data-place': place }, kids)
    menuKeys(menu)
    return menu
  }

  const mi = (attrs, ...kids) => h('button', { type: 'button', class: 'mi', role: 'menuitem', tabindex: '-1', ...attrs }, kids)

  // ── Builders ──
  function plusMenu(id = 'plus-menu', place) {
    const kids = M.plusMenu.map((e) => {
      if (e.section) return h('div', { class: 'menu-cap', role: 'presentation' }, e.section)
      if (e.sep) return h('hr', { 'aria-hidden': 'true' })
      if (e.edit) return mi({}, icon('gear'), h('span', { class: 'lbl' }, e.label))
      if (e.more) return mi({}, icon('dots'), h('span', { class: 'lbl' }, e.label), h('span', { class: 'key' }, e.key))
      return mi(
        {},
        agentMark(e.kind),
        h('span', { class: 'lbl' }, e.label),
        h('span', { class: 'hint' }, e.hint),
        h('span', { class: 'key' }, e.key || '')
      )
    })
    return makeMenu(id, 'New tab', kids, place)
  }

  function tabRow(tab, member) {
    return mi(
      { class: `mi${member ? ' member' : ''}`, 'aria-current': tab.current ? 'true' : null },
      status(tab.status),
      agentMark(tab.kind),
      h('span', { class: 'lbl' }, tab.title),
      h('span', { class: 'hint' }, tab.model || M.agents[tab.kind].short)
    )
  }

  // A project's tab list: a header, then every tab; a group or split is a row and its members under it.
  function projectMenu(p, place) {
    const tabs = p.current ? M.tabs : M.otherTabs[p.id] || []
    const rows = []
    for (const t of tabs) {
      if (t.members) {
        rows.push(
          mi(
            { 'aria-current': t.current ? 'true' : null },
            icon(t.group === 'split' ? 'split' : 'group'),
            h('span', { class: 'lbl' }, t.title),
            h('span', { class: 'hint grp' }, `${t.group === 'split' ? 'split' : 'group'} · ${t.members.length}`)
          )
        )
        for (const m of t.members) rows.push(tabRow(m, true))
      } else rows.push(tabRow(t))
    }
    const count = tabs.reduce((n, t) => n + (t.members ? t.members.length : 1), 0)
    return makeMenu(
      `pm-${p.id}`,
      `${p.name} tabs`,
      [
        h('div', { class: 'menu-head' }, h('span', { class: 'pd', style: `--c:${projectVar(p)}` }), h('b', {}, p.name), h('span', { class: 'path' }, `${count} tabs · ${p.path}`)),
        h('div', { class: 'menu-scroll' }, rows),
        h('hr', { 'aria-hidden': 'true' }),
        mi({}, icon('window'), h('span', { class: 'lbl' }, p.current ? 'This window' : 'Go to window'), h('span', { class: 'key' }, p.current ? '' : '⌘`'))
      ],
      place
    )
  }

  function terminal(lines, cursor) {
    const pre = h('pre', { class: 'term', 'aria-label': 'terminal output' })
    for (const [cls, text] of lines) pre.append(cls ? h('span', { class: cls }, text) : text, '\n')
    if (cursor) pre.append(h('span', { class: 'cursor', 'aria-hidden': 'true' }))
    return pre
  }

  function fileTree() {
    return h(
      'ul',
      { class: 'tree', role: 'tree', 'aria-label': 'Files' },
      M.files.map((f) =>
        h(
          'li',
          { role: 'treeitem', 'aria-selected': f.sel ? 'true' : null, 'aria-expanded': f.dir ? String(!!f.open) : null, style: `--d:${f.d}`, tabindex: f.sel ? '0' : '-1' },
          f.dir ? icon(f.open ? 'chev' : 'chevr') : h('span', { class: 'ic-gap' }),
          icon(f.dir ? 'folder' : 'file'),
          h('span', { class: 'lbl' }, f.name),
          f.mod ? h('span', { class: 'mod' }, f.mod) : null
        )
      )
    )
  }

  function roomLog() {
    return h(
      'ol',
      { class: 'room' },
      M.room.map((m) =>
        h(
          'li',
          {},
          h('div', { class: 'who' }, m.kind === 'person' ? h('span', { class: 'am' }, '•') : agentMark(m.kind), h('b', {}, m.who), h('time', {}, m.time)),
          h('p', {}, m.text)
        )
      )
    )
  }

  // ── Review strip and the light/dark switch (dark-mode-toggle: system, light, dark) ──
  function reviewStrip(current, note, extra) {
    const pages = [
      ['a-hearth.html', 'A · Hearth'],
      ['b-graphite.html', 'B · Graphite'],
      ['c-rail.html', 'C · Rail']
    ]
    const meta = document.querySelector('meta[name="color-scheme"]')
    const now = meta.content === 'light dark' ? 'system' : meta.content
    const opt = (v, l) => h('label', {}, h('input', { type: 'radio', name: 'scheme', value: v, checked: v === now }), l)
    const fs = h('fieldset', { class: 'scheme' }, h('legend', { class: 'sr-only' }, 'Colour scheme'), opt('system', 'System'), opt('light', 'Light'), opt('dark', 'Dark'))
    fs.addEventListener('change', (e) => {
      const v = e.target.value
      try {
        if (v === 'system') localStorage.removeItem('al-mock-scheme')
        else localStorage.setItem('al-mock-scheme', v)
      } catch {}
      meta.content = v === 'system' ? 'light dark' : v
    })
    addEventListener('storage', (e) => {
      if (e.key === 'al-mock-scheme') meta.content = e.newValue ?? 'light dark'
    })
    return h(
      'div',
      { class: 'review', role: 'region', 'aria-label': 'Review controls (not part of the app)' },
      h('b', {}, 'agentloft · directions'),
      h('nav', { 'aria-label': 'Directions' }, pages.map(([f, l]) => h('a', { href: f, 'aria-current': f === current ? 'page' : null }, l))),
      h('span', { class: 'note' }, note),
      extra || null,
      fs
    )
  }

  // Open a menu on load (the + menu, as the brief asks to show it).
  function openOnLoad(menu) {
    requestAnimationFrame(() => {
      try {
        menu.showPopover()
      } catch {}
    })
  }

  window.UI = { h, icon, status, agentMark, projectVar, wireMenu, makeMenu, mi, plusMenu, projectMenu, terminal, fileTree, roomLog, reviewStrip, openOnLoad, M }
})()
