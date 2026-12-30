// The plugin pages of Settings: Plugins (installed, Discover) and each plugin's own page, over the session; and the
// nav's "Plugin settings" list. The screens themselves take a `PluginApi` and plain data (see shapes.ts).

import type { HostStatus, PlacementId, PluginInfo, ProjectId, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useApp } from '../../context.ts'
import { navigate } from '../../router.ts'
import { connected, sessionApi } from './api.ts'
import { Discover, DiscoverDetail } from './Discover.tsx'
import type { FlowEnv } from './flows.tsx'
import { Installed } from './Installed.tsx'
import { PluginIcon } from './Approve.tsx'
import { LockedSecrets } from './Secrets.tsx'
import { PluginPage, type PanelPlace } from './PluginPage.tsx'
import type { Model } from '../../session/model.ts'
import { SettingsView } from '../../plugins/SettingsView.tsx'

/** Each plugin's backends, as `plugin.status` read them and `plugin.host` changes them since. */
export function useHosts(plugins: readonly PluginInfo[] | null): ReadonlyMap<string, readonly HostStatus[]> {
  const { session } = useApp()
  const [hosts, setHosts] = useState<ReadonlyMap<string, readonly HostStatus[]>>(new Map())
  const ids = (plugins ?? []).map((p) => p.id).join('\n')
  useEffect(() => {
    let live = true
    const put = (plugin: string, f: (old: readonly HostStatus[]) => readonly HostStatus[]) =>
      setHosts((m) => new Map(m).set(plugin, f(m.get(plugin) ?? [])))
    let off = () => {}
    const read = () => {
      for (const id of ids ? ids.split('\n') : [])
        session.call('plugin.status', { plugin: id }).then(
          (r) => live && put(id, () => r.hosts),
          () => {},
        )
    }
    const watch = (c: typeof session.client) => {
      off()
      off = c ? c.on('plugin.host', (d) => put(d.plugin, (old) => [...old.filter((h) => h.project !== d.host.project), d.host])) : () => {}
      if (c) read()
    }
    watch(session.client)
    const stop = session.onClient(watch)
    return () => {
      live = false
      off()
      stop()
    }
  }, [session, ids])
  return hosts
}

const failed = (hosts: readonly HostStatus[] | undefined) => (hosts ?? []).some((h) => h.state === 'failed')

function useEnv(from: ProjectInfo | null): { env: FlowEnv; trusted: boolean } {
  const { session, model } = useApp()
  // A new api on each connection: what the screens read, they read again over it (a fresh load connects after they
  // are drawn; a reconnect may follow changes).
  const [api, setApi] = useState(() => sessionApi(session))
  useEffect(() => session.onClient((c) => c && setApi(sessionApi(session))), [session])
  const env = useMemo<FlowEnv>(() => ({ api, project: from ? { id: from.id, name: from.name } : null, projects: model.projects }), [api, from, model.projects])
  return { env, trusted: model.me.kind === 'localShell' || (model.me.kind === 'owner' && model.me.trusted) }
}

/** `/settings/plugins[/discover]`. */
export function PluginsPage({ sub, from }: { sub: string | undefined; from: ProjectInfo | null }): ReactNode {
  const { model } = useApp()
  const plugins = useMemo(() => model.plugins ?? [], [model.plugins])
  const hosts = useHosts(model.plugins)
  const { env, trusted } = useEnv(from)
  const stopped = useMemo(() => new Set(plugins.filter((p) => failed(hosts.get(p.id))).map((p) => p.id)), [plugins, hosts])
  if (sub === 'discover') return <Discover plugins={plugins} env={env} {...(model.settings ? { saved: model.settings.pluginIndex } : {})} />
  return <Installed plugins={plugins} env={env} trusted={trusted} stopped={stopped} secrets={<LockedSecrets />} />
}

/** `/settings/plugin/<id>`: an installed plugin's page, or an index entry's. */
export function PluginSettings({ id, from }: { id: string; from: ProjectInfo | null }): ReactNode {
  const { model } = useApp()
  const hosts = useHosts(model.plugins)
  const { env } = useEnv(from)
  const p = model.plugins?.find((x) => x.id === id)
  const view = useSettingsView(p, from?.id ?? null)
  if (!p) return <DiscoverDetail id={id} env={env} />
  return (
    <PluginPage
      key={p.id}
      p={p}
      env={env}
      stopped={failed(hosts.get(p.id))}
      plugins={model.plugins ?? []}
      {...(from ? { panelAt: (v: string) => panelPlace(model, p.id, v, from.id) } : {})}
      {...(view === undefined ? {} : { settingsView: <SettingsView key={view} placement={view} /> })}
    />
  )
}

/** Where a plugin's panel is in a project; null: nowhere. */
export function panelPlace(m: Model, plugin: string, view: string, project: ProjectId): PanelPlace | null {
  const mine = Object.values(m.views).filter((v) => v.plugin === plugin && v.view === view && v.project === project && v.place !== 'settings')
  const l = m.layouts[project]?.layout
  const side = (['left', 'bottom', 'right'] as const).find((s) => l?.[s].some((d) => 'placement' in d && mine.some((v) => v.placement === d.placement)))
  if (side) return side
  if (!mine.length) return null
  return mine.some((v) => v.place === 'tab') ? 'tab' : 'window'
}

/** A plugin's settings view on its page. An app plugin has one, in the model. A project plugin's is the picked
 * project's, which only `plugin.list` asked with that project carries; with no project picked it has none. */
export function useSettingsView(p: PluginInfo | undefined, project: string | null): PlacementId | undefined {
  const { session } = useApp()
  const [read, setRead] = useState<{ key: string; view: PlacementId | null } | null>(null)
  const id = p?.id ?? null
  // Asked again when the plugin, its version or the project changes.
  const key = p?.scope === 'project' && project !== null ? `${p.id}\n${p.version}\n${project}` : null
  useEffect(() => {
    if (key === null || id === null || project === null) return
    let live = true
    connected(session)
      .then(() => session.call('plugin.list', { project }))
      .then((r) => live && setRead({ key, view: r.plugins.find((x) => x.id === id)?.settingsView ?? null }))
      .catch(() => live && setRead({ key, view: null }))
    return () => {
      live = false
    }
  }, [session, key, id, project])
  if (!p) return undefined
  if (p.scope === 'app') return p.settingsView
  return read && read.key === key ? (read.view ?? undefined) : undefined
}

/** The nav's "Plugin settings": each installed plugin, marked when it stopped or is off in this project. */
export function PluginNav({ current, from, onGo }: { current: string | null; from: ProjectInfo | null; onGo: () => void }): ReactNode {
  const { model } = useApp()
  const hosts = useHosts(model.plugins)
  const plugins = model.plugins ?? []
  if (plugins.length === 0) return null
  return (
    <>
      <li className="nav-sep" aria-hidden="true" />
      <li className="nav-cap">Plugin settings</li>
      {plugins.map((p) => (
        <li key={p.id}>
          <a
            href={`/settings/plugin/${encodeURIComponent(p.id)}`}
            aria-current={current === p.id ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault()
              onGo()
              navigate({ page: 'settings', section: 'plugin', sub: p.id })
            }}
          >
            <PluginIcon icon={p.icon} plugin={p.id} />
            {p.name}
            {failed(hosts.get(p.id)) ? (
              <span className="tail" title={`${p.name} stopped`}>
                <span className="al-st" data-st="exited" />
              </span>
            ) : from && !p.on.includes(from.id) ? (
              <span className="off" title={`Off in ${from.name}`}>
                off here
              </span>
            ) : null}
          </a>
        </li>
      ))}
    </>
  )
}

/** The Plugins entry's badge: how many have an update. */
export function UpdatesBadge(): ReactNode {
  const { model } = useApp()
  const n = (model.plugins ?? []).filter((p) => p.update).length
  return n ? (
    <span className="al-badge" style={{ marginLeft: 'auto' }} title={`${n} ${n === 1 ? 'update' : 'updates'}`}>
      {n}
    </span>
  ) : null
}
