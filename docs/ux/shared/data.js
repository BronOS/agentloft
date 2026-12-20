// Made-up data for the screens. Every project, tab, plugin, device, person and line of output here is invented.
window.MOCK = (() => {
  const projects = [
    { id: 'harbor', name: 'harbor-api', path: '~/code/harbor-api', color: 'blue', current: true },
    { id: 'lumen', name: 'lumen-web', path: '~/code/lumen-web', color: 'green' },
    { id: 'tide', name: 'tidepool', path: '~/code/tidepool', color: 'purple' },
    { id: 'field', name: 'field-notes', path: '~/notes/field-notes', color: 'orange' }
  ]

  // Agents are named by their adapter; core never hard-codes one (foundations §4).
  const agents = {
    claude: { label: 'Claude Code', short: 'Claude', glyph: 'C' },
    codex: { label: 'Codex', short: 'Codex', glyph: 'X' },
    // A third adapter plugin, installed from the index (Step 3.4; shown with ?kite=…). Its mark is the manifest's.
    kite: { label: 'Kite', short: 'Kite', glyph: 'K' },
    shell: { label: 'Shell', short: 'Shell', glyph: '$' },
    command: { label: 'Command', short: 'Cmd', glyph: '▸' }
  }

  // Statuses are the foundation's set (§4): starting, busy, waiting, needs-you, exited, unknown.
  const t = (id, kind, title, status, extra = {}) => ({ id, kind, title, status, ...extra })

  // harbor-api's tab strip: 17 entries, one tab group of three and one split of two: 20 terminals.
  const tabs = [
    t('t1', 'claude', 'auth refactor', 'busy', { model: 'Opus 5.5' }),
    t('t2', 'codex', 'rate limiter', 'waiting', { model: 'gpt-6.2-sol' }),
    {
      id: 'g1', group: 'tabs', title: 'Review', color: 'purple', active: 1,
      members: [
        t('t3', 'claude', 'reviewer', 'needs-you', { model: 'Sonnet 5.5' }),
        t('t4', 'codex', 'second look', 'waiting', { model: 'gpt-6.2-sol' }),
        t('t5', 'shell', 'tests', 'exited')
      ]
    },
    {
      id: 's1', group: 'split', title: 'webhooks', active: 0, current: true,
      members: [
        t('t6', 'claude', 'webhook retries', 'busy', { model: 'Opus 5.5' }),
        t('t7', 'shell', 'zsh', 'waiting')
      ]
    },
    t('t8', 'command', 'pnpm dev', 'busy'),
    t('t9', 'command', 'lazygit', 'waiting'),
    t('t10', 'claude', 'scratch', 'waiting', { model: 'Haiku 5.5' }),
    t('t11', 'claude', 'migrations', 'needs-you', { model: 'Opus 5.5' }),
    t('t12', 'codex', 'api docs', 'busy', { model: 'gpt-6.2-sol' }),
    t('t13', 'shell', 'logs', 'waiting'),
    t('t14', 'claude', 'flaky test hunt', 'waiting', { model: 'Sonnet 5.5' }),
    t('t15', 'codex', 'openapi types', 'exited', { model: 'gpt-6.2-sol' }),
    t('t16', 'shell', 'psql', 'waiting'),
    t('t17', 'claude', 'release notes', 'starting', { model: 'Haiku 5.5' }),
    t('t18', 'command', 'pi', 'waiting'),
    t('t19', 'codex', 'triage bot', 'unknown', { model: 'gpt-6.2-sol' }),
    t('t20', 'claude', 'error budget', 'waiting', { model: 'Opus 5.5' })
  ]

  const otherTabs = {
    lumen: [
      t('l1', 'claude', 'landing page', 'waiting', { model: 'Opus 5.5' }),
      t('l2', 'command', 'vite', 'busy'),
      t('l3', 'codex', 'a11y pass', 'needs-you', { model: 'gpt-6.2-sol' }),
      t('l4', 'shell', 'zsh', 'waiting'),
      t('l5', 'codex', 'copy ideas', 'waiting', { model: 'gpt-6.2-sol' }),
      t('l6', 'shell', 'storybook', 'busy')
    ],
    tide: [
      t('p1', 'claude', 'sensor ingest', 'busy', { model: 'Opus 5.5' }),
      t('p2', 'shell', 'cargo watch', 'busy'),
      t('p3', 'shell', 'zsh', 'waiting')
    ],
    field: [
      t('f1', 'claude', 'weekly digest', 'waiting', { model: 'Sonnet 5.5' }),
      t('f2', 'shell', 'zsh', 'waiting')
    ]
  }

  // The + menu: the person's own list (Settings › New tab menu), agents first, each with its model. Every entry
  // chooses where it opens (place: tab, split, bottom, right, overlay) and whether it keeps running when hidden (keep);
  // a few have their own shortcut (key). Step 3.2.
  const plusMenu = [
    { section: 'Agents' },
    { kind: 'claude', label: 'Claude Code', hint: 'Opus 5.5', key: '⌘T', place: 'tab' },
    { kind: 'codex', label: 'Codex', hint: 'gpt-6.2-sol', place: 'tab' },
    { more: true, label: 'Agent and model…' }, // no key of its own: ⇧⌘T opens this menu (Settings › Keyboard)
    { section: 'Terminal' },
    { kind: 'shell', label: 'Shell', hint: 'zsh', place: 'tab' },
    { kind: 'shell', id: 'quick', label: 'Quick terminal', hint: 'zsh', place: 'overlay', keep: true, key: '⌃`', scope: 'app' },
    { kind: 'command', label: 'pnpm dev', hint: 'project', place: 'tab', scope: 'project' },
    { kind: 'command', id: 'dlogs', label: 'docker logs', hint: 'project', place: 'bottom', keep: true, scope: 'project' },
    { kind: 'command', id: 'lazygit', label: 'lazygit', hint: 'app', place: 'overlay', keep: false, key: '⌥⌘G', scope: 'app' },
    { kind: 'command', id: 'htop', label: 'htop', hint: 'app', place: 'overlay', keep: true, scope: 'app' },
    { kind: 'command', label: 'pi', hint: 'app', place: 'split', scope: 'app' },
    { sep: true },
    { edit: true, label: 'Edit this menu…' }
  ]
  const PLACES = { tab: 'Tab', split: 'Split beside', bottom: 'Bottom panel', right: 'Right panel', overlay: 'Overlay' }

  // Terminal output. Each line is [class, text]; '' is plain text.
  const term = {
    claude: [
      ['dim', '╭─ Claude Code ─ webhook retries ─────────────────────────╮'],
      ['dim', '│  ~/code/harbor-api · Opus 5.5                          │'],
      ['dim', '╰─────────────────────────────────────────────────────────╯'],
      ['', ''],
      ['user', '> retries should back off and stop after the 5th failure'],
      ['', ''],
      ['ok', '● Read src/webhooks/deliver.ts (142 lines)'],
      ['ok', '● Read src/webhooks/deliver.test.ts (88 lines)'],
      ['', '  The worker retries at a fixed 2 s and never gives up.'],
      ['', '  Plan: exponential backoff with jitter, cap at 5, then'],
      ['', '  mark the delivery `dead` and emit `webhook.dead`.'],
      ['', ''],
      ['ok', '● Update src/webhooks/deliver.ts'],
      ['add', '  +  const delay = Math.min(30_000, 500 * 2 ** attempt)'],
      ['add', '  +  if (attempt >= MAX_ATTEMPTS) return markDead(job)'],
      ['del', '  -  await sleep(2000)'],
      ['', ''],
      ['busy', '✻ Running tests… (12s · esc to interrupt)']
    ],
    shell: [
      ['dim', 'harbor-api on main [!] via ⬢ v22'],
      ['prompt', '❯ pnpm test webhooks --watch'],
      ['', ''],
      ['', ' RUN  v4.1.0 ~/code/harbor-api'],
      ['', ''],
      ['ok', ' ✓ deliver.test.ts > retries with backoff (3 ms)'],
      ['ok', ' ✓ deliver.test.ts > stops after five failures (2 ms)'],
      ['ok', ' ✓ deliver.test.ts > emits webhook.dead (1 ms)'],
      ['err', ' ✗ deliver.test.ts > keeps the order per endpoint'],
      ['err', '   → expected [ 1, 2, 3 ] to equal [ 1, 3, 2 ]'],
      ['', ''],
      ['', ' Tests  3 passed | 1 failed (4)'],
      ['dim', ' Waiting for file changes…']
    ],
    bottom: [
      ['dim', 'harbor-api on main via ⬢ v22'],
      ['prompt', '❯ docker compose logs -f api'],
      ['', 'api-1  | 12:04:11 POST /hooks/stripe 202 4ms'],
      ['', 'api-1  | 12:04:12 deliver job=8812 attempt=2 delay=1000ms'],
      ['err', 'api-1  | 12:04:13 deliver job=8812 failed: ECONNRESET'],
      ['', 'api-1  | 12:04:15 deliver job=8812 attempt=3 delay=2000ms']
    ],
    quick: [
      ['dim', 'Quick terminal · keeps running when hidden · Ctrl+D ends it'],
      ['prompt', '❯ gh pr checks 412'],
      ['ok', '✓ build     1m12s'],
      ['ok', '✓ lint        38s'],
      ['busy', '* e2e       running'],
      ['prompt', '❯ ']
    ]
  }

  const files = [
    { d: 0, name: 'harbor-api', dir: true, open: true },
    { d: 1, name: '.github', dir: true },
    { d: 1, name: 'docs', dir: true },
    { d: 1, name: 'src', dir: true, open: true },
    { d: 2, name: 'auth', dir: true },
    { d: 2, name: 'billing', dir: true },
    { d: 2, name: 'webhooks', dir: true, open: true },
    { d: 3, name: 'deliver.ts', mod: 'M', sel: true },
    { d: 3, name: 'deliver.test.ts', mod: 'M' },
    { d: 3, name: 'queue.ts' },
    { d: 3, name: 'sign.ts' },
    { d: 2, name: 'server.ts' },
    { d: 1, name: 'test', dir: true },
    { d: 1, name: 'package.json' },
    { d: 1, name: 'README.md' },
    { d: 1, name: 'tsconfig.json' }
  ]

  const room = [
    { who: 'reviewer', kind: 'claude', text: 'deliver.ts: the cap reads MAX_ATTEMPTS but the config key is maxAttempts.', time: '12:01' },
    { who: 'second look', kind: 'codex', text: 'Agree. Also the jitter is missing; two workers retry in lockstep.', time: '12:02' },
    { who: 'you', kind: 'person', text: 'Add jitter, keep the cap at 5.', time: '12:03' },
    { who: 'webhook retries', kind: 'claude', text: 'On it. Tests running.', time: '12:04' }
  ]


  // ── Plugins. scope: 'app' (one process, account-like, same everywhere) or 'project' (per project).
  // perProject: settings that can differ per project. on: projects where it is turned on.
  const plugins = [
    { id: 'files', name: 'Files', by: 'agentloft', version: '1.2.0', scope: 'project', icon: 'files', installed: true, on: ['harbor', 'lumen', 'tide', 'field'],
      blurb: 'A file tree of the project in a panel.', caps: ['Read files in the project folder'], settings: true },
    { id: 'mail', name: 'Mail', by: 'example-labs', version: '0.9.3', scope: 'app', icon: 'mail', installed: true, on: ['harbor', 'field'],
      blurb: 'Your inbox in a panel; send a message to an agent.', caps: ['Connect to the mail servers of the accounts you add', 'Keep account passwords in agentloft’s secret store', 'Show notifications'], settings: true },
    { id: 'team', name: 'Team', by: 'agentloft', version: '2.0.1', scope: 'project', icon: 'room', installed: true, on: ['harbor', 'lumen'],
      blurb: 'Rooms where agents and you talk; a lead and members.', caps: ['Send text to agents through the send gate', 'Run rooms'], settings: true },
    // Step 3.4: the bundled plugins. They are listed like any plugin, marked Bundled: they can be turned off, not removed.
    // The two adapters (one agent each, see adapters below) and Latest reply (agentloft.reply), built on the public API
    // only: Read and Copy; notes come in a later version.
    { id: 'agentloft.claude', name: 'Claude Code', by: 'agentloft', version: '2.4.1', scope: 'app', icon: 'term', installed: true, bundled: true, on: ['harbor', 'lumen', 'tide', 'field'],
      blurb: 'The Claude Code agent: starts it, shows its status, resumes its sessions.', caps: [] },
    { id: 'agentloft.codex', name: 'Codex', by: 'agentloft', version: '1.12.0', scope: 'app', icon: 'term', installed: true, bundled: true, on: ['harbor', 'lumen', 'tide', 'field'],
      blurb: 'The Codex agent: starts it in a home of its own, shows its status, resumes its sessions.', caps: [] },
    { id: 'reply', name: 'Latest reply', by: 'agentloft', version: '1.0.0', scope: 'app', icon: 'note', installed: true, bundled: true, on: ['harbor', 'lumen', 'tide', 'field'],
      blurb: 'A button on an agent’s terminal: its latest reply, to read and copy.', caps: ['Read the latest reply of agents in this project'], settings: true },
    { id: 'speak', name: 'Speak', by: 'example-labs', version: '0.4.0', scope: 'app', icon: 'mic', installed: true, on: ['harbor', 'lumen', 'tide', 'field'],
      blurb: 'Reads replies aloud.', caps: ['Connect to the voice service you choose', 'Play audio'], settings: true },
    { id: 'picks', name: 'Quick picks', by: 'example-labs', version: '3.1.0', scope: 'app', icon: 'bolt', installed: true, on: ['harbor', 'lumen', 'tide', 'field'], globalOnly: true,
      blurb: 'A cheap model that answers yes/no and picks from lists, for agents.', caps: ['Connect to api.example-models.dev', 'Give agents a skill'], settings: true },
    // Step 3.3: installed from a git tag, and linked from a folder (the plugin's author working on it).
    { id: 'editor', name: 'Editor', by: 'Ana Ruiz', version: '0.3.1', scope: 'project', icon: 'pen', installed: true, on: ['harbor', 'lumen', 'tide'], settings: true,
      blurb: 'Edit a file in a tab or over the window, with a language server you choose.', caps: [],
      source: { kind: 'git', url: 'https://github.com/anaruiz/aloft-editor', tag: 'v0.3.1', commit: '9f2c1ab', moved: '77ad0e3', approved: '14 Dec' } },
    { id: 'notes', name: 'Field notes', by: 'you', version: '0.1.0', scope: 'app', icon: 'note', installed: true, on: ['harbor', 'field'], settings: true,
      blurb: 'Notes for each project, kept in a folder you choose.', caps: [], failing: true,
      source: { kind: 'linked', path: '~/code/aloft-notes', approved: 'today' } },
    { id: 'calendar', name: 'Calendar', by: 'example-labs', version: '1.4.2', scope: 'app', icon: 'calendar', installed: false, rating: 'Popular', cat: 'Productivity',
      blurb: 'Today’s events in a strip; meeting reminders.', caps: ['Connect to the calendar accounts you add', 'Show notifications'] },
    { id: 'issues', name: 'Issues', by: 'example-labs', version: '2.2.0', scope: 'project', icon: 'list', installed: false, cat: 'Work',
      blurb: 'The project’s issues in a panel; hand one to an agent.', caps: ['Connect to the issue tracker you choose', 'Send text to agents through the send gate'] },
    { id: 'reviewer', name: 'Reviewer', by: 'agentloft', version: '0.8.0', scope: 'project', icon: 'eye', installed: true, on: ['harbor', 'lumen'], cat: 'Code', settings: true,
      source: { kind: 'index', approved: '12 Dec' },
      blurb: 'Review an agent’s diff in a roomy overlay, with notes it reads.', caps: ['Read files in the project folder', 'Run git'] },
    { id: 'annotate', name: 'Annotate', by: 'agentloft', version: '0.5.1', scope: 'app', icon: 'pen', installed: false, cat: 'Code',
      blurb: 'Notes on any page in the Browser, sent to an agent.', caps: ['Read pages you open in the Browser'] },
    { id: 'fjord', name: 'Fjord theme', by: 'example-labs', version: '1.0.0', scope: 'app', icon: 'palette', installed: false, cat: 'Themes',
      blurb: 'A cool blue theme, light and dark.', caps: ['None: colours only'] },
    { id: 'old-tool', name: 'Legacy sync', by: 'example-labs', version: '0.2.0', scope: 'app', icon: 'sync', installed: false, cat: 'Work', needs: '0.4',
      blurb: 'Syncs notes to a folder.', caps: ['Write to ~/Sync'] }
  ]

  // Agents come from adapter plugins (ADR 0005), one agent each. What the adapter's detect() says: installed, version,
  // signed in, models, efforts. No providers (D6): which account and endpoint a model runs on is the harness's own
  // config. Claude and Codex are bundled; Kite stands for any third adapter plugin from the index.
  const adapters = [
    { id: 'claude', name: 'Claude Code', program: 'claude', plugin: 'agentloft.claude', by: 'agentloft', bundled: true, version: '2.4.1', cli: '2.1.4', models: ['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'], def: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'codex', name: 'Codex', program: 'codex', plugin: 'agentloft.codex', by: 'agentloft', bundled: true, version: '1.12.0', cli: '0.98.0', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], def: 'gpt-6.2-sol', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
    { id: 'kite', name: 'Kite', program: 'kite', plugin: 'example.kite', by: 'example-labs', version: '0.3.0', cli: '1.3.0', models: ['kite-2', 'kite-2 mini'], def: 'kite-2', efforts: null, third: true }
  ]
  // Each adapter's state, picked by URL for the mock-ups: ?claude=missing&codex=signin, and ?kite=… to have Kite.
  //   ready: can start. missing: its program is not installed. signin: installed, not signed in (it signs in in its
  //   own tab). off: its plugin is off in this project. approve: bundled and never approved (asked at first start).
  //   new (Kite only): installed a moment ago, so its entry is new in the + menu.
  const q = new URLSearchParams(location.search)
  const agentState = (id) => {
    const v = q.get(id)
    if (id === 'kite') return v == null ? 'absent' : ['missing', 'signin', 'off'].includes(v) ? v : v === 'new' ? 'new' : 'ready'
    return ['missing', 'signin', 'off', 'approve'].includes(v) ? v : 'ready'
  }
  for (const a of adapters) a.state = agentState(a.id)
  if (adapters[2].state !== 'absent') {
    plugins.push({ id: 'example.kite', name: 'Kite', by: 'example-labs', version: '0.3.0', scope: 'app', icon: 'term', installed: true, on: ['harbor', 'lumen', 'tide', 'field'], cat: 'Agents',
      blurb: 'The Kite agent in agentloft: starts it and shows its status.', caps: [] })
    const i = plusMenu.findIndex((e) => e.more)
    plusMenu.splice(i, 0, { kind: 'kite', label: 'Kite', hint: 'kite-2', place: 'tab', fresh: adapters[2].state === 'new' })
  }

  const devices = [
    { name: 'This Mac', kind: 'Desktop app', trusted: true, seen: 'now', current: true },
    { name: 'Work laptop', kind: 'Desktop app · paired', seen: '2 h ago' },
    { name: 'Phone', kind: 'Browser · paired', seen: 'yesterday' }
  ]
  const guests = [
    { name: 'Sam (guest)', access: 'read', tabs: 'webhooks, api docs, reviewer', since: '12:01', live: true },
    { name: 'Robin (guest)', access: 'write', tabs: 'all tabs', since: 'yesterday', live: false }
  ]
  const servers = [
    { name: 'This Mac', addr: 'local', state: 'connected', projects: 4 },
    { name: 'build-box', addr: 'ssh build-box.lan', state: 'connected', projects: 2, version: 'same' },
    { name: 'lab-server', addr: 'https://lab.example.net:7433', state: 'pin', projects: 0 }
  ]

  return { projects, agents, tabs, otherTabs, plusMenu, PLACES, term, files, room, plugins, adapters, devices, guests, servers }
})()
