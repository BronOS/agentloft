// Made-up data shared by every direction page, so the pages differ in design, not in content.
// Every project, tab and line of output here is invented.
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
    openrouter: { label: 'OpenRouter', short: 'OpenRouter', glyph: 'R' },
    local: { label: 'Local model', short: 'Local', glyph: 'L' },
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
    t('t10', 'local', 'scratch', 'waiting', { model: 'qwen3-coder 30B' }),
    t('t11', 'claude', 'migrations', 'needs-you', { model: 'Opus 5.5' }),
    t('t12', 'openrouter', 'api docs', 'busy', { model: 'kimi-k3' }),
    t('t13', 'shell', 'logs', 'waiting'),
    t('t14', 'claude', 'flaky test hunt', 'waiting', { model: 'Sonnet 5.5' }),
    t('t15', 'codex', 'openapi types', 'exited', { model: 'gpt-6.2-sol' }),
    t('t16', 'shell', 'psql', 'waiting'),
    t('t17', 'claude', 'release notes', 'starting', { model: 'Haiku 5.5' }),
    t('t18', 'command', 'pi', 'waiting'),
    t('t19', 'shell', 'deploy', 'unknown'),
    t('t20', 'claude', 'error budget', 'waiting', { model: 'Opus 5.5' })
  ]

  const otherTabs = {
    lumen: [
      t('l1', 'claude', 'landing page', 'waiting', { model: 'Opus 5.5' }),
      t('l2', 'command', 'vite', 'busy'),
      t('l3', 'codex', 'a11y pass', 'needs-you', { model: 'gpt-6.2-sol' }),
      t('l4', 'shell', 'zsh', 'waiting'),
      t('l5', 'local', 'copy ideas', 'waiting', { model: 'llama 4 scout' }),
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

  // The + menu: the person's own list (Settings › New tab menu), agents first, each with its model.
  const plusMenu = [
    { section: 'Agents' },
    { kind: 'claude', label: 'Claude Code', hint: 'Opus 5.5', key: '⌘T' },
    { kind: 'codex', label: 'Codex', hint: 'gpt-6.2-sol' },
    { kind: 'openrouter', label: 'OpenRouter', hint: 'kimi-k3' },
    { kind: 'local', label: 'Local model', hint: 'qwen3-coder 30B' },
    { more: true, label: 'Agent and model…', key: '⇧⌘T' },
    { section: 'Terminal' },
    { kind: 'shell', label: 'Shell', hint: 'zsh', key: '⌥⌘T' },
    { kind: 'command', label: 'pnpm dev', hint: 'project' },
    { kind: 'command', label: 'lazygit', hint: 'app' },
    { kind: 'command', label: 'pi', hint: 'app' },
    { sep: true },
    { edit: true, label: 'Edit this menu…' }
  ]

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

  return { projects, agents, tabs, otherTabs, plusMenu, term, files, room }
})()
