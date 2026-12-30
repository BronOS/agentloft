// Settings, in two named parts: what is this browser's or this app's own, and what is the daemon's, under its
// computer's name (docs/design/017-remote §0). A menu of pages on the left, search across every setting on top, Back to the project (Esc).

import { appWindow } from '@agentloft/sdk/bridge.ts'
import type { ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useApp } from '../context.ts'
import { projectColour } from '../main/entries.ts'
import { selection } from '../main/tabs.ts'
import { lastMainRoute, navigate } from '../router.ts'
import { Icon, Notice } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { Toasts } from '../ui/toast.tsx'
import { AgentsSection, AgentsTail } from '../agents/AgentsSection.tsx'
import { Access } from './Access.tsx'
import { NewTabMenu } from './NewTabMenu.tsx'
import { General } from './General.tsx'
import { Keyboard } from './Keyboard.tsx'
import { Network } from './Network.tsx'
import { Daemons } from './Daemons.tsx'
import { atStart, computerName, useNetwork } from './network.ts'
import { Rooms } from './Rooms.tsx'
import { Appearance, Projects } from './pages.tsx'
import { Whose } from './parts.tsx'
import { PluginsAsk } from './plugins/Asked.tsx'
import { PluginNav, PluginSettings, PluginsPage, UpdatesBadge } from './plugins/Section.tsx'

/** A daemon stopped or updated meanwhile does not serve it. */
const Files = lazy(() => import('./Files.tsx').catch(() => ({ default: FilesGone })))

/** What a page is drawn with: its sub-page, and the project Settings was opened from. */
type PageArgs = { sub: string | undefined; from: ProjectInfo | null }

type SettingsPage = { id: string; label: string; icon: IconName; render: (a: PageArgs) => ReactNode; finds: string[]; tail?: () => ReactNode }

/** What a person sees and types with: this browser's or this app's own. */
export const CLIENT_PAGES: SettingsPage[] = [
  // Only the app keeps a list of daemons: a browser's is its bookmarks.
  ...(appWindow?.daemons
    ? [
        {
          id: 'daemons',
          label: 'Daemons',
          icon: 'server' as const,
          render: () => <Daemons />,
          finds: ['Connect to another daemon', 'Other computers', 'Install the daemon on this computer'],
        },
      ]
    : []),
  {
    id: 'appearance',
    label: 'Appearance',
    icon: 'palette',
    render: () => <Appearance />,
    finds: ['Theme', 'Light or dark', 'Overlay size', 'Font', 'Size', 'Cursor blinks', 'Panels make room for the agent', 'The agent’s least width', 'The agent’s least height', 'Close button', 'Ask before closing a tab', 'Ask before closing a tab in a project'],
  },
  {
    id: 'keyboard',
    label: 'Keyboard',
    icon: 'keyboard',
    render: ({ sub }) => <Keyboard sub={sub} />,
    finds: ['Keyboard shortcuts', 'Scheme', 'On Macs', 'On Linux and other computers'],
  },
]

/** What runs, and who may use it: the daemon's, the one this window's project is on. */
export const DAEMON_PAGES: SettingsPage[] = [
  {
    id: 'network',
    label: 'Network',
    icon: 'globe',
    render: () => <Network />,
    finds: ['Listen address', 'Port', 'Allowed IPs', 'Public URL', 'Reset to localhost only'],
  },
  {
    id: 'access',
    label: 'Access',
    icon: 'users',
    render: ({ from }) => <Access from={from} />,
    finds: ['Clients', 'Allow a client', 'Guests', 'Invite a guest'],
  },
  { id: 'projects', label: 'Projects', icon: 'folder', render: () => <Projects />, finds: ['Project name', 'Project colour', 'Remove a project', 'Folders a project may show'] },
  {
    id: 'new-tab',
    label: 'New tab menu',
    icon: 'plus',
    render: () => <NewTabMenu />,
    finds: ['New tab menu entries', 'New tab starts', 'Switch to a tab I open'],
  },
  {
    id: 'agents',
    label: 'Agents',
    icon: 'cpu',
    render: ({ sub, from }) => <AgentsSection from={from} {...(sub ? { focus: sub } : {})} />,
    finds: ['Agents', 'Check again', 'On here', 'Get more agents'],
    tail: () => <AgentsTail />,
  },
  {
    id: 'rooms',
    label: 'Rooms',
    icon: 'room',
    render: () => <Rooms />,
    finds: ['Pause a room that runs without you', 'Deliveries before it pauses'],
  },
  {
    id: 'files',
    label: 'Files',
    icon: 'file',
    render: () => (
      <Suspense fallback={null}>
        <Files />
      </Suspense>
    ),
    finds: ['File types', 'What opens a file', 'Every other file opens with', 'Open a file type with a command', 'System app for files', 'Default editor'],
  },
  {
    id: 'plugins',
    label: 'Plugins',
    icon: 'puzzle',
    render: ({ sub, from }) => <PluginsPage sub={sub} from={from} />,
    finds: ['Installed plugins', 'Discover plugins', 'Add a plugin from a folder', 'Add a plugin from git', 'Updates'],
    tail: () => <UpdatesBadge />,
  },
  {
    id: 'general',
    label: 'General',
    icon: 'gear',
    render: () => <General />,
    finds: ['When the app quits', 'Start when I log in', 'Stop agentloft and all sessions', 'When a program exits', 'Open pages in', 'Home page'],
  },
]

export const PAGES: SettingsPage[] = [...CLIENT_PAGES, ...DAEMON_PAGES]

/** Whether a search finds a setting: every word of it is in the name, in any order. An "e" at a word's end may be
 * missing there, so "close tab" finds "closing a tab". */
export const finds = (name: string, query: string): boolean => {
  const n = name.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => n.includes(w.length > 3 ? w.replace(/e$/, '') : w))
}

export function Settings({ section, sub }: { section: string | undefined; sub?: string | undefined }) {
  const { model } = useApp()
  // A plugin's own page sits under "Plugin settings", not in the list of pages.
  const plugin = section === 'plugin' && sub ? sub : null
  const page = PAGES.find((p) => p.id === (plugin ? 'plugins' : section)) ?? PAGES.find((p) => p.id === 'general')!
  // Back to where the main window was: the project (and tab) Settings was opened from.
  const back = lastMainRoute()
  const from = selection(model, back).project
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const [network] = useNetwork()
  const computer = computerName(network)
  const client = appWindow ? 'this app' : 'this browser'
  const hits = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    return PAGES.flatMap((p) => [p.label, ...p.finds].filter((f) => finds(f, q)).map((f) => ({ page: p, what: f })))
  }, [query])

  useEffect(() => {
    const name = plugin ? (model.plugins?.find((p) => p.id === plugin)?.name ?? 'Plugin') : page.label
    document.title = `${name} — Settings — agentloft`
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        search.current?.focus()
      } else if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement && e.target.value)) {
        navigate(back)
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [page, back, plugin, model.plugins])

  return (
    <div className="settings">
      <aside className="nav" aria-label="Settings">
        <div className="nav-top">
          <b>Settings</b>
        </div>
        {/* A long project name ends in an ellipsis; the whole of it stays the button's name, and its tooltip. */}
        <button type="button" className="back al-ghost" title={from ? `Back to ${from.name}` : undefined} onClick={() => navigate(back)}>
          <Icon name="back" />
          {from ? <span className="pd" style={projectColour(from)} /> : null}
          <span className="bk">{from ? `Back to ${from.name}` : 'Back to projects'}</span>
          <kbd>Esc</kbd>
        </button>
        <div className="search">
          <Icon name="search" />
          <input
            ref={search}
            type="search"
            placeholder="Search all settings"
            aria-label="Search all settings"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <ul className="nav-list">
          {(
            [
              [client, CLIENT_PAGES],
              [computer, DAEMON_PAGES],
            ] as const
          ).map(([part, pages]) => [
            <li key={part} className="nav-part">
              {atStart(part)}
            </li>,
            ...pages.map((p) => (
            <li key={p.id}>
              <a
                href={`/settings/${p.id}`}
                aria-current={p.id === page.id && !plugin ? 'page' : undefined}
                onClick={(e) => {
                  e.preventDefault()
                  setQuery('')
                  navigate({ page: 'settings', section: p.id })
                }}
              >
                <Icon name={p.icon} />
                {p.label}
                {p.tail?.()}
              </a>
            </li>
            )),
          ])}
          <PluginNav current={plugin} from={from} onGo={() => setQuery('')} />
        </ul>
      </aside>
      <main className="main" data-frame-clip>
        <div className="content">
          {query.trim() ? (
            <>
              <div className="phead">
                <h1>Results for “{query.trim()}”</h1>
              </div>
              {hits.length === 0 ? <p className="al-subtle">No setting matches.</p> : null}
              <ul className="al-set-card results">
                {hits.map((h) => (
                  <li key={`${h.page.id}/${h.what}`}>
                    <a
                      href={`/settings/${h.page.id}`}
                      onClick={(e) => {
                        e.preventDefault()
                        setQuery('')
                        navigate({ page: 'settings', section: h.page.id })
                      }}
                    >
                      {h.what}
                      <span className="al-subtle">{h.page.label}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </>
          ) : plugin ? (
            <PluginSettings id={plugin} from={from} />
          ) : (
            <Whose value={CLIENT_PAGES.includes(page) ? client : `daemon on ${computer}`}>{page.render({ sub, from })}</Whose>
          )}
        </div>
      </main>
      <div className="toast-stack">
        <PluginsAsk />
        <Toasts />
      </div>
    </div>
  )
}

function FilesGone() {
  return (
    <Notice tone="warn" title="This page could not be loaded" actions={[{ label: 'Reload', primary: true, onClick: () => location.reload() }]}>
      agentloft was updated or stopped while this page was open.
    </Notice>
  )
}
