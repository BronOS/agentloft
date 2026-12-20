// Step 3.3: the mock plugins' manifests, and the permission words generated from them (design §12; security-grace's
// table in shared/memos/security-grace-memo-detail.md). The words are never written per plugin: words(manifest) builds
// them, in grace's order: run first, then write access, then net (with D18's page line when the plugin has views),
// then the rest. An update lists only what is new (diff). Classic script; needs shared/data.js first.
;(() => {
  const M = window.MOCK
  // capabilities: run (names or "$setting:key"), files ([where, 'read'|'write']), net (hosts or "public"),
  // protocol (rights), services, oauth (hosts), commands, guests. views: does it have pages (D18).
  const MANIFESTS = {
    files: { version: '1.2.0', views: ['zone'], capabilities: { files: [['$project', 'read']] } },
    mail: { version: '0.9.3', views: ['zone', 'settings'], guests: false, capabilities: { net: ['$setting:imapHost', '$setting:smtpHost'], protocol: ['notify', 'links.open'] } },
    team: { version: '2.0.1', views: ['zone', 'tab'], capabilities: { protocol: ['terminals.read', 'terminals.open'], commands: ['room'] } },
    reply: { version: '1.0.4', views: ['overlay'], capabilities: { protocol: ['terminals.read'] } },
    speak: { version: '0.4.0', views: [], capabilities: { net: ['api.voice.example.com'] } },
    picks: { version: '3.1.0', views: [], capabilities: { net: ['api.example-models.dev'], commands: ['pick'] } },
    reviewer: { version: '0.8.0', views: ['tab', 'zone', 'overlay'], guests: true, capabilities: { run: ['git'], files: [['$project', 'read']], net: ['api.github.com'], protocol: ['terminals.read', 'links.open', 'notify'] } },
    editor: { version: '0.3.1', views: ['tab', 'overlay'], capabilities: { run: ['$setting:languageServer'], files: [['$project', 'write']], protocol: ['files.outside'], services: { provides: ['editor'] } } },
    notes: { version: '0.1.0', views: ['zone'], capabilities: { files: [['$setting:folder', 'write']], commands: ['note'] } },
    calendar: { version: '1.4.2', views: ['slot', 'overlay'], capabilities: { net: ['www.googleapis.com'], oauth: ['accounts.google.com'], protocol: ['notify'] } },
    issues: { version: '2.2.0', views: ['zone', 'tab'], capabilities: { run: ['gh'], files: [['$project', 'read']], net: ['api.issues.example.com'], protocol: ['notify', 'links.open'], commands: ['issues'] } },
    'reviewer@0.9.0': { version: '0.9.0', views: ['tab', 'zone', 'overlay'], guests: true, capabilities: { run: ['git', 'gh'], files: [['$project', 'write']], net: ['api.github.com'], protocol: ['terminals.read', 'links.open', 'notify'] } },
    // Not in the index: what "Add from a folder" and "Add from a git URL" find in the mock.
    todo: { version: '0.0.1', views: ['zone'], capabilities: { files: [['$project', 'read']], commands: ['todo'] } },
    deploys: { version: '1.2.0', views: ['tab', 'slot'], capabilities: { run: ['kubectl'], net: ['api.example-ci.dev'], protocol: ['notify'], commands: ['deploys'] } },
    annotate: { version: '0.5.1', views: ['overlay'], capabilities: { protocol: ['notify'] } },
    fjord: { version: '1.0.0', views: [], capabilities: {} },
    'old-tool': { version: '0.2.0', views: [], capabilities: { files: [['~/Sync', 'write']] } },
    // Step 3.4: agent adapters (D19). The words come from the manifest's agent entry: the program it starts, with
    // settings it chooses, and the files of the home core builds for it (agent.home: link and copy).
    'agentloft.claude': { version: '2.4.1', views: [], agent: { program: 'claude' }, capabilities: {} },
    'agentloft.codex': { version: '1.12.0', views: [], agent: { program: 'codex', home: { env: 'CODEX_HOME', link: ['~/.codex/auth.json'], copy: ['~/.codex/config.toml'] } }, capabilities: {} },
    'example.kite': { version: '0.3.0', views: [], agent: { program: 'kite' }, capabilities: {} }
  }

  const code = (s) => ({ code: s })
  const list = (xs) => xs.flatMap((x, i) => [i ? (i === xs.length - 1 ? ' and ' : ', ') : '', code(x)])
  const SET = (k) => k.startsWith('$setting:')
  const PROTOCOL = {
    'terminals.read': 'See what your terminals show',
    'terminals.open': 'Open terminals in your projects; what runs in them runs as you',
    'files.outside': 'Read files outside the project that you open from it, read-only',
    'links.open': 'Open links in your browser when you click',
    'transfers.offer': 'Offer files for you to download',
    notify: 'Show notifications'
  }
  const where = (w) => (w === '$project' ? 'in this project' : w === '$data' ? 'in its own data folder' : w)

  /** One permission: { key, tone: 'run'|'write'|'net'|'page'|'read'|'other', icon, text: [string|{code}], more? }. */
  function words(m) {
    const c = m.capabilities || {}
    const out = []
    // D19: an adapter starts its program as the person, with argv and settings it chooses; then the home's files.
    if (m.agent) {
      out.push({ key: `agent:${m.agent.program}`, tone: 'run', icon: 'warn', text: ['Starts ', code(m.agent.program), ' as you, with settings it chooses'], more: 'A program it starts can do anything you can.' })
      const hm = m.agent.home
      if (hm) out.push({ key: 'agent:home', tone: 'read', icon: 'files', text: ['Reads your ', ...[...(hm.link || []).map((x) => [code(x), ' (linked)']), ...(hm.copy || []).map((x) => [code(x), ' (copied)'])].flatMap((x, i, all) => [i ? (i === all.length - 1 ? ' and ' : ', ') : '', ...x])] })
    }
    const run = (c.run || []).filter((x) => !SET(x))
    const runSet = (c.run || []).filter(SET)
    if (run.length) out.push({ key: `run:${run.join(',')}`, tone: 'run', icon: 'warn', text: ['Run ', ...list(run), ' as you, outside the sandbox'], more: 'A program it runs can do anything you can.' })
    // D23: opening terminals sits with run: what runs in a terminal runs as the person.
    if ((c.protocol || []).includes('terminals.open')) out.push({ key: 'p:terminals.open', tone: 'run', icon: 'warn', text: [PROTOCOL['terminals.open']], more: 'A program in a terminal can do anything you can.' })
    if (runSet.length) out.push({ key: 'run:$setting', tone: 'run', icon: 'warn', text: ['Run programs you choose in its settings, as you, outside the sandbox'], more: 'You approve each program when you save it.' })
    for (const [w, mode] of c.files || []) if (mode === 'write') out.push({ key: `write:${w}`, tone: 'write', icon: 'pen', text: SET(w) ? ['Read and change a folder you choose in its settings'] : w.startsWith('$') ? [`Read and change files ${where(w)}`] : ['Read and change ', code(w)], more: SET(w) ? 'You approve the folder when you save it.' : w === '$project' ? 'Never .git, .claude or editor settings folders.' : null })
    const net = c.net === 'public' ? 'public' : (c.net || []).filter((x) => !SET(x))
    const netSet = c.net === 'public' ? [] : (c.net || []).filter(SET)
    if (net === 'public') out.push({ key: 'net:public', tone: 'net', icon: 'globe', text: ['Load anything from the public internet'], more: 'Never your own computer or local network.' })
    else for (const host of net) out.push({ key: `net:${host}`, tone: 'net', icon: 'globe', text: ['Connect to ', code(host)] })
    // D21: a host picked in its settings is a grant asked for when the owner saves it.
    if (netSet.length) out.push({ key: 'net:$setting', tone: 'net', icon: 'globe', text: ['Connect to servers you choose in its settings'], more: 'You approve each server when you save it. Never your own computer or local network.' })
    if ((m.views || []).length && (net === 'public' || net.length || netSet.length)) out.push({ key: 'page', tone: 'page', icon: 'info', text: ['Its views can send what they show to any website'], more: 'A page can leave for another address; the desktop app stops that, a browser cannot.' })
    for (const [w, mode] of c.files || []) if (mode === 'read') out.push({ key: `read:${w}`, tone: 'read', icon: 'files', text: SET(w) ? ['Read a folder you choose in its settings'] : w.startsWith('$') ? [`Read files ${where(w)}`] : ['Read ', code(w)] })
    for (const host of c.oauth || []) out.push({ key: `oauth:${host}`, tone: 'other', icon: 'key', text: ['Sign in to ', code(host), ' for you'], more: 'The sign-in is kept in agentloft’s secret store.' })
    for (const p of (c.protocol || []).filter((x) => x !== 'terminals.open')) out.push({ key: `p:${p}`, tone: 'other', icon: p === 'notify' ? 'bell' : p.startsWith('terminals') ? 'term' : p === 'links.open' ? 'external' : 'file', text: [PROTOCOL[p]] })
    for (const s of c.services?.provides || []) out.push({ key: `sp:${s}`, tone: 'other', icon: 'link', text: ['Share data with plugins that use ', code(s)] })
    for (const s of c.services?.uses || []) out.push({ key: `su:${s}`, tone: 'other', icon: 'link', text: ['Read what other plugins provide as ', code(s)] })
    if (m.guests) out.push({ key: 'guests', tone: 'other', icon: 'users', text: ['Can be shown to guests you invite'] })
    for (const cmd of c.commands || []) out.push({ key: `cmd:${cmd}`, tone: 'other', icon: 'term', text: ['Add the command ', code(`aloft ${cmd}`), '; your agents can run it'] })
    if (!out.length) out.push({ key: 'none', tone: 'other', icon: 'check', text: ['Nothing: it only changes colours'] })
    return out
  }
  /** An update lists only what is new (design §12): the capabilities the new version has and the old did not, as
   * words, each marked new; then what was already allowed. A read that became a write counts as new. */
  function diff(from, to) {
    const fc = from.capabilities || {}, tc = to.capabilities || {}
    const not = (xs, ys, k = (x) => JSON.stringify(x)) => (xs || []).filter((x) => !(ys || []).some((y) => k(y) === k(x)))
    const added = {
      run: not(tc.run, fc.run),
      files: not(tc.files, fc.files),
      net: tc.net === 'public' ? (fc.net === 'public' ? [] : 'public') : not(tc.net, fc.net === 'public' ? [] : fc.net),
      oauth: not(tc.oauth, fc.oauth),
      protocol: not(tc.protocol, fc.protocol),
      commands: not(tc.commands, fc.commands),
      services: { provides: not(tc.services?.provides, fc.services?.provides), uses: not(tc.services?.uses, fc.services?.uses) }
    }
    const fresh = words({ views: (to.views || []).length && !(from.views || []).length ? to.views : [], guests: to.guests && !from.guests, capabilities: added }).filter((w) => w.key !== 'none')
    const had = new Set(fresh.map((w) => w.key))
    const kept = words(from).filter((w) => !had.has(w.key.replace('read:', 'write:')))
    return { fresh: fresh.map((w) => ({ ...w, isNew: true })), kept }
  }
  /** Draw words as a list (needs kit.js's UI). */
  function wordList(ws, { compact } = {}) {
    const { h, icon } = window.UI
    return h('ul', { class: `perms${compact ? ' compact' : ''}` }, ws.map((w) =>
      h('li', { 'data-tone': w.tone, 'data-new': w.isNew ? '' : null }, icon(w.icon),
        h('span', { class: 'pw' }, h('span', { class: 'pt' }, w.text.map((x) => (typeof x === 'string' ? x : h('code', {}, x.code)))), w.more ? h('small', {}, w.more) : null),
        w.isNew ? h('span', { class: 'al-chip', 'data-tone': 'warn', style: { marginLeft: 'auto' } }, 'New') : null)))
  }

  M.plugins.push(
    { id: 'todo', name: 'To-do', by: 'you', version: '0.0.1', scope: 'project', icon: 'list', local: true, blurb: 'A to-do list per project, in a panel.', caps: [] },
    { id: 'deploys', name: 'Deploys', by: 'example-ops', version: '1.2.0', scope: 'project', icon: 'server', local: true, blurb: 'Your deploys in a tab and a strip in the bar.', caps: [] })
  for (const p of M.plugins) if (MANIFESTS[p.id]) p.manifest = MANIFESTS[p.id]
  window.ALPerm = { MANIFESTS, words, diff, wordList }
})()
