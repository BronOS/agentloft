// Settings › Plugins › Installed: every plugin with its switch for this project, what needs the owner (an update, a
// moved tag, a revoked or stopped plugin), and Add (from a folder, git, Discover).

import type { BundledPlugin, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { navigate } from '../../router.ts'
import { Icon, Notice } from '../../ui/kit.tsx'
import { Menu, MenuItem } from '../../ui/menu.tsx'
import { toast } from '../../ui/toast.tsx'
import { Head, Switch } from '../parts.tsx'
import { SourceLine } from './Approve.tsx'
import { stageThen, useFlows, type FlowEnv } from './flows.tsx'
import { PluginCard } from './Pictures.tsx'
import type { PluginInfo } from './shapes.ts'
import './plugins.css'

const go = (sub?: string) => navigate(sub ? { page: 'settings', section: 'plugins', sub } : { page: 'settings', section: 'plugins' })

export function PluginTabs({ at, installed }: { at: 'installed' | 'discover'; installed: number }): ReactNode {
  return (
    <nav className="al-tabs plug-tabs" aria-label="Plugins">
      <a
        href="/settings/plugins"
        aria-current={at === 'installed' ? 'page' : undefined}
        onClick={(e) => {
          e.preventDefault()
          go()
        }}
      >
        Installed <span className="al-badge al-quiet">{installed}</span>
      </a>
      <a
        href="/settings/plugins/discover"
        aria-current={at === 'discover' ? 'page' : undefined}
        onClick={(e) => {
          e.preventDefault()
          go('discover')
        }}
      >
        Discover
      </a>
    </nav>
  )
}

export function AddMenu({ open, trusted }: { open: ReturnType<typeof useFlows>['open']; trusted: boolean }): ReactNode {
  return (
    <Menu
      label="Add a plugin"
      trigger={(t) => (
        <button type="button" {...t}>
          <Icon name="plus" />
          Add
          <Icon name="chev" />
        </button>
      )}
    >
      {/* A linked folder runs its code as the owner: only from the trusted device (the desktop app) or the local shell.
          Where it can be done goes on a line of its own, so the menu's width never clips the item's name. */}
      <MenuItem onSelect={() => open({ kind: 'folder' })} disabled={!trusted} className={trusted ? undefined : 'add-folder'}>
        <Icon name="folder" />
        {trusted ? (
          <span className="al-lbl">From a folder on this computer…</span>
        ) : (
          <span className="two">
            <span>From a folder on this computer…</span>
            <small>
              In the desktop app, or <code>aloft plugin link</code>
            </small>
          </span>
        )}
      </MenuItem>
      <MenuItem onSelect={() => open({ kind: 'git' })}>
        <Icon name="git" />
        <span className="al-lbl">From a git URL…</span>
      </MenuItem>
      <MenuItem onSelect={() => navigate({ page: 'settings', section: 'plugins', sub: 'discover' })}>
        <Icon name="search" />
        <span className="al-lbl">From Discover</span>
      </MenuItem>
    </Menu>
  )
}

/** The installed plugins that the index has a newer version of. Update… fetches it and shows what is new before anything changes;
 * with more than one, Update all… does so for them together. */
export function Updates({ plugins, env, open }: { plugins: readonly PluginInfo[]; env: FlowEnv; open: ReturnType<typeof useFlows>['open'] }): ReactNode {
  const ready = plugins.filter((p) => p.update)
  const several = ready.length > 1
  return (
    <>
      {several ? (
        <div className="pl-update">
          <Notice
            tone="info"
            icon="download"
            title={`${ready.length} plugins have an update`}
            actions={[{ label: 'Update all…', primary: true, onClick: () => open({ kind: 'updateAll', plugins: ready }) }]}
          >
            You see what is new in each before anything installs, and their data stays.
          </Notice>
        </div>
      ) : null}
      {ready.map((p) => (
        <div key={p.id} className="pl-update">
          <Notice
            tone="info"
            icon="download"
            title={`Update ready: ${p.name} ${p.update!.version}`}
            actions={[{ label: 'Update…', primary: !several, onClick: () => stageThen(env.api, open, { kind: 'update', plugin: p.id }, why) }]}
          >
            {`You have ${p.version}. You see what is new before it installs, and its data stays.`}
          </Notice>
        </div>
      ))}
    </>
  )
}

/** Fetches the index now. What it finds comes as each plugin's own update; the words say how it goes and how it ended.
 * They have a line of their own under the buttons, there also while it is empty: nothing in the head moves for them. */
function CheckUpdates({ api, ready: n, children }: { api: FlowEnv['api']; ready: number; children: ReactNode }): ReactNode {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  const check = () => {
    if (state === 'busy') return
    setState('busy')
    api.indexList(true).then(
      () => setState('done'),
      (e: unknown) => {
        setState('idle')
        toast(`Not checked: ${why(e)}`, { error: true })
      },
    )
  }
  const words = { idle: '', busy: 'Checking…', done: n ? `${n === 1 ? '1 update is' : `${n} updates are`} ready.` : 'No updates.' }
  return (
    <div className="pl-acts">
      {/* Not `disabled` while it checks: that would take the keyboard's place away. */}
      <button type="button" aria-disabled={state === 'busy'} onClick={check}>
        Check for updates
      </button>
      {children}
      <output className="al-help">{words[state]}</output>
    </div>
  )
}

/** What a plugin's row or page says needs the owner: revoked, waiting for approval, a moved tag. */
export function PluginNotices({ p, env, open }: { p: PluginInfo; env: FlowEnv; open: ReturnType<typeof useFlows>['open'] }): ReactNode {
  const out: ReactNode[] = []
  if (p.state === 'revoked')
    out.push(
      <Notice key="revoked" tone="error" title={`${p.name} was withdrawn`}>
        {p.revokedReason ?? 'Its index withdrew this version, so agentloft stopped it.'}
      </Notice>,
    )
  if (p.state === 'needsApproval')
    out.push(
      <Notice
        key="approve"
        tone="warn"
        title={`${p.name} waits for your approval`}
        actions={[{ label: 'Review…', primary: true, onClick: () => stageThen(env.api, open, { kind: 'update', plugin: p.id }, why) }]}
      >
        It asks for more than you approved, so it does not run until you look.
      </Notice>,
    )
  if (p.tagMoved && (p.source.kind === 'git' || p.source.kind === 'index')) {
    const src = p.source
    out.push(
      <Notice
        key="moved"
        tone="warn"
        title={`The tag ${src.tag} moved`}
        actions={[{ label: `Review ${p.tagMoved.commit}…`, onClick: () => open({ kind: 'git', url: src.url, tag: src.tag }) }]}
      >
        {`${src.url.replace(/^https:\/\//, '')} now has ${src.tag} at ${p.tagMoved.commit}. You installed it at ${src.commit}, and that is what keeps running: agentloft never follows a moved tag.`}
      </Notice>,
    )
  }
  return out.length ? out : null
}

export function Installed({
  plugins,
  env,
  trusted,
  stopped = new Set(),
  secrets,
}: {
  plugins: readonly PluginInfo[]
  env: FlowEnv
  /** This device is the trusted one (a linked folder only from there). */
  trusted: boolean
  stopped?: ReadonlySet<string>
  /** What there is to say about the store of secrets. */
  secrets?: ReactNode
}): ReactNode {
  const { open, node } = useFlows(env)
  const here = env.project
  const toggle = (p: PluginInfo, project: ProjectId, on: boolean) =>
    void env.api.enable(p.id, project, on).catch((e: unknown) => toast(`Not changed: ${why(e)}`, { error: true }))
  const waiting = useBundled(env, plugins)
  return (
    <>
      <Head
        title="Plugins"
        sub={`${plugins.length} installed.${here ? ` The switch turns a plugin on or off in ${here.name}; its page has the rest.` : ''}`}
        right={
          <CheckUpdates api={env.api} ready={plugins.filter((p) => p.update).length}>
            <AddMenu open={open} trusted={trusted} />
          </CheckUpdates>
        }
      />
      <PluginTabs at="installed" installed={plugins.length} />
      {secrets}
      <Updates plugins={plugins} env={env} open={open} />
      {plugins.length === 0 && waiting.length === 0 ? (
        <div className="al-empty">
          <b>No plugins yet</b>
          <span>Find one in Discover, or add one from git or a folder.</span>
        </div>
      ) : (
        <div className="al-set-card pl-list">
          {plugins.map((p) => (
            <div key={p.id} className="pl-item">
              <div className="pl-row">
                <PluginCard id={p.id} icon={p.icon} picture={p.pictures?.card} api={env.api} />
                <div className="t">
                  <b>
                    {p.name}
                    {p.source.kind === 'bundled' ? (
                      <span className="al-chip ag-new" title="Comes with agentloft: it can be turned off, not removed">
                        Bundled
                      </span>
                    ) : null}
                  </b>
                  {p.description ? <small>{p.description}</small> : null}
                  {p.source.kind !== 'index' ? <SourceLine source={p.source} /> : null}
                </div>
                {stopped.has(p.id) ? (
                  <span className="al-chip" data-tone="error">
                    Stopped
                  </span>
                ) : here ? (
                  <label className="here">
                    <span>{`On in ${here.name}`}</span>
                    <Switch checked={p.on.includes(here.id)} onChange={(e) => toggle(p, here.id, e.target.checked)} aria-label={`${p.name} on in ${here.name}`} />
                  </label>
                ) : (
                  <span />
                )}
                <a
                  className="al-btn al-small al-ghost"
                  href={`/settings/plugin/${encodeURIComponent(p.id)}`}
                  onClick={(e) => {
                    e.preventDefault()
                    navigate({ page: 'settings', section: 'plugin', sub: p.id })
                  }}
                >
                  Settings
                  <Icon name="chevr" />
                </a>
              </div>
              <PluginNotices p={p} env={env} open={open} />
            </div>
          ))}
          {waiting.map((b) => (
            <div key={b.id} className="pl-item">
              <div className="pl-row">
                <PluginCard id={b.id} icon={b.icon} picture={b.pictures?.card} api={env.api} />
                <div className="t">
                  <b>
                    {b.name}
                    <span className="al-chip ag-new" title="Comes with agentloft: it can be turned off, not removed">
                      Bundled
                    </span>
                  </b>
                  <small>Bundled, not approved yet. It does nothing until you look at what it may do.</small>
                </div>
                <span />
                <button
                  type="button"
                  className="al-small"
                  aria-label={`Review and approve ${b.name}…`}
                  onClick={() => stageThen(env.api, open, { kind: 'bundled', id: b.id }, why)}
                >
                  Review and approve…
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {node}
    </>
  )
}

/** The bundled plugins not approved yet, read again when the installed list changes (one was just approved). */
function useBundled(env: FlowEnv, plugins: readonly PluginInfo[]): readonly BundledPlugin[] {
  const [waiting, setWaiting] = useState<readonly BundledPlugin[]>([])
  const ids = plugins.map((p) => p.id).join(' ')
  useEffect(() => {
    let live = true
    // A daemon without the method shows no line: nothing to approve here then.
    // One approved a moment ago is installed now, whatever an answer read before that says.
    const installed = new Set(ids.split(' '))
    env.api.bundled().then(
      (b) => live && setWaiting(Array.isArray(b) ? b.filter((x) => !installed.has(x.id)) : []),
      () => live && setWaiting([]),
    )
    return () => {
      live = false
    }
  }, [env.api, ids])
  return waiting
}
