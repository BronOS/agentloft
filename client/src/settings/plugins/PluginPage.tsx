// A plugin's page in Settings: its setup steps, where it runs, whether guests see it, its settings (and its own
// settings view under them), what it was approved for, and its log. Uninstall in the head.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { ProjectId, Zone } from '@agentloft/sdk/protocol.gen.ts'
import { Fragment, useState, type ReactNode } from 'react'
import { why } from '../../context.ts'
import { goToView } from '../../plugins/wanted.ts'
import { navigate } from '../../router.ts'
import { Icon, Notice } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { Group, Head, Row, Switch } from '../parts.tsx'
import { SourceLine } from './Approve.tsx'
import { Fields } from './Fields.tsx'
import { useFlows, type FlowEnv } from './flows.tsx'
import { PluginNotices, Updates } from './Installed.tsx'
import { Log } from './Log.tsx'
import { PermList } from './Permissions.tsx'
import { PluginCard, Screenshot } from './Pictures.tsx'
import type { PluginInfo } from './shapes.ts'
import './plugins.css'
import { ItsAgent } from '../../agents/ItsAgent.tsx'

export type VisibilityConfirm = ((what: { kind: 'visibility'; plugin: string; project: ProjectId }) => Promise<string | null>) | null

const fail = (e: unknown) => toast(`Not changed: ${why(e)}`, { error: true })

const systemConfirm: VisibilityConfirm = bridge ? (what) => bridge!.confirmWiden(what) : null

/** The setup steps: each the plugin's own words and button; then "it works", for a plugin that answers the check. */
function Setup({ p, env }: { p: PluginInfo; env: FlowEnv }): ReactNode {
  const steps = p.setup ?? []
  const [done, setDone] = useState<string[]>([])
  const [check, setCheck] = useState<{ ok: boolean; message: string } | null>(null)
  const checks = p.setupCheck === true
  if (steps.length === 0 && !checks) return null
  const project = env.project?.id
  const all = steps.every((s) => done.includes(s.id))
  return (
    <div className="steps">
      {steps.map((s, i) => {
        const ok = done.includes(s.id)
        return (
          <div key={s.id} className={`step${ok ? ' done' : ''}`}>
            <span className="n">{ok ? <Icon name="check" /> : i + 1}</span>
            <div className="b">
              <b>{s.title}</b>
              <span>{s.text}</span>
            </div>
            {ok ? null : (
              <button
                type="button"
                className="al-primary"
                onClick={() =>
                  env.api.setup(p.id, s.id, project).then(
                    () => setDone((d) => [...d, s.id]),
                    (e: unknown) => toast(`${s.button}: ${why(e)}`, { error: true }),
                  )
                }
              >
                {s.button}
              </button>
            )}
          </div>
        )
      })}
      {checks ? (
        <div className={`step${check?.ok ? ' done' : ''}`}>
          <span className="n">{check?.ok ? <Icon name="check" /> : steps.length + 1}</span>
          <div className="b">
            <b>Check it works</b>
            <span>{check ? check.message : `${p.name} tries what it is for and says what it found.`}</span>
          </div>
          <button
            type="button"
            disabled={!all}
            onClick={() =>
              env.api.check(p.id, project).then(setCheck, (e: unknown) => setCheck({ ok: false, message: why(e) }))
            }
          >
            Run the check
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function PluginPage({
  p,
  env,
  stopped = false,
  settingsView,
  confirm = systemConfirm,
  plugins = [],
  panelAt,
}: {
  p: PluginInfo
  env: FlowEnv
  stopped?: boolean
  /** The plugin's own settings view, drawn under its rows (a host for its frame). */
  settingsView?: ReactNode
  confirm?: VisibilityConfirm
  /** The installed plugins, to name the ones that hold this one back from guests. */
  plugins?: readonly PluginInfo[]
  /** Where a panel of it is in this project's window now; null: closed. */
  panelAt?: (view: string) => PanelPlace | null
}): ReactNode {
  const { open, node } = useFlows(env)
  const here = env.project
  const on = here ? p.on.includes(here.id) : false
  const others = env.projects.filter((x) => x.id !== here?.id)
  const onIn = env.projects.filter((x) => p.on.includes(x.id)).length
  const enable = (project: ProjectId, v: boolean) => env.api.enable(p.id, project, v).catch(fail)
  const showGuests = async (v: boolean) => {
    if (!here) return
    try {
      // Showing a plugin to guests widens what they see: in the desktop app the system asks too.
      const approval = v && confirm ? await confirm({ kind: 'visibility', plugin: p.id, project: here.id }) : undefined
      if (approval === null) return
      await env.api.visibility(p.id, here.id, v, approval)
    } catch (e) {
      fail(e)
    }
  }
  const grants = p.grants.map((g) => (typeof g.value === 'string' ? g.value : JSON.stringify(g.value)))
  return (
    <>
      <Head
        card={<PluginCard id={p.id} icon={p.icon} picture={p.pictures?.card} api={env.api} />}
        title={p.name}
        sub={`${p.author ? `${p.author}, ` : ''}version ${p.version}, ${p.scope === 'app' ? 'the same in every project' : 'can differ per project'}`}
        about={p.description}
        right={
          <>
            {p.source.kind === 'bundled' ? (
              <span className="al-chip" title="It comes with agentloft: turn it off instead">
                Bundled: cannot be removed
              </span>
            ) : (
              <button type="button" className="al-ghost" onClick={() => open({ kind: 'uninstall', plugin: p })}>
                Uninstall…
              </button>
            )}
          </>
        }
      />
      {p.source.kind !== 'index' ? (
        <p className="page-src">
          <SourceLine source={p.source} />
        </p>
      ) : null}
      <div className="page-notes">
        <Updates plugins={[p]} env={env} open={open} />
        <PluginNotices p={p} env={env} open={open} />
        {stopped ? (
          <Notice
            tone="error"
            title={`${p.name} stopped`}
            actions={[{ label: 'Start again', primary: true, onClick: () => void env.api.restart(p.id, here?.id).catch(fail) }]}
          >
            It crashed again and again, so agentloft stopped trying. Its views say so and wait. Its log is below.
          </Notice>
        ) : null}
        {here && !on && p.state === 'ok' ? (
          <Notice tone="off" title={`${p.name} is off in ${here.name}`} actions={[{ label: `Turn on in ${here.name}`, primary: true, onClick: () => void enable(here.id, true) }]}>
            Its settings below still apply where it is on.
          </Notice>
        ) : null}
      </div>
      <Setup p={p} env={env} />
      {p.pictures?.screenshot ? <Screenshot id={p.id} name={p.name} picture={p.pictures.screenshot} api={env.api} /> : null}
      <ItsAgent plugin={p.id} />
      {here ? (
        <Group title="Where it runs">
          {p.newProjects === undefined ? null : (
            <Row label="Every project" help={everyWords(p.newProjects, onIn, env.projects.length)}>
              {p.newProjects || p.on.length > 0 ? (
                <button type="button" onClick={() => void env.api.enable(p.id, null, false).catch(fail)}>
                  Turn off everywhere
                </button>
              ) : null}
              {p.newProjects && onIn === env.projects.length ? null : (
                <button type="button" onClick={() => void env.api.enable(p.id, null, true).catch(fail)}>
                  Turn on everywhere
                </button>
              )}
            </Row>
          )}
          <Row id="plugin-on-here" label={`On in ${here.name}`} help={on ? 'Its views and buttons show in this project.' : 'Off here: no views, no buttons, no data from this project.'}>
            <Switch id="plugin-on-here" checked={on} onChange={(e) => void enable(here.id, e.target.checked)} />
          </Row>
          {others.length ? (
            <Row label="Other projects" help={`On in ${p.on.filter((x) => x !== here.id).length} of ${others.length}.`}>
              <button type="button" onClick={() => void Promise.all(env.projects.filter((x) => !p.on.includes(x.id)).map((x) => enable(x.id, true)))}>
                Turn on in all current projects
              </button>
            </Row>
          ) : null}
          {p.guestAware ? (
            <Row id="plugin-guests" label={`Guests see it in ${here.name}`} help={<GuestsHelp held={p.guestsHeldBy?.find((h) => h.project === here.id)?.by ?? []} plugins={plugins} />}>
              <Switch id="plugin-guests" checked={p.guests.includes(here.id)} onChange={(e) => void showGuests(e.target.checked)} />
            </Row>
          ) : null}
        </Group>
      ) : null}
      {here && on && p.state !== 'revoked' && p.panels?.length ? (
        <Group title="Panels">
          {p.panels.map((x) => (
            <Row key={x.view} label={x.title} help={panelAt ? panelWords(panelAt(x.view), here.name) : undefined}>
              <button
                type="button"
                aria-label={`Show ${x.title}`}
                onClick={() =>
                  env.api.openPanel(p.id, here.id, x.view).then(
                    (placement) => goToView(here.id, placement),
                    (e: unknown) => toast(`${x.title} is not shown: ${why(e)}`, { error: true }),
                  )
                }
              >
                Show
              </button>
            </Row>
          ))}
        </Group>
      ) : null}
      <Fields plugin={p.id} pluginName={p.name} project={here} api={env.api} />
      {settingsView}
      <section className="al-set-group" id="permissions" aria-label="Permissions">
        <div className="al-set-head">
          <div>
            <h2>Permissions</h2>
            <p>
              {p.newProjects === undefined
                ? `What you approved for ${p.version}, on ${new Date(p.approvedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}. An update that asks for more asks again.`
                : `It comes approved with agentloft, and an update of agentloft does not ask. ${
                    p.permissions.some((x) => x.new) ? 'The last update lets it do what is marked New.' : 'This is what it may do.'
                  }`}
            </p>
          </div>
        </div>
        <div className="al-set-card perm-card">
          <PermList perms={p.permissions} compact />
          {p.updateTypes?.length ? (
            <p className="al-help">
              An update added {p.updateTypes.length === 1 ? 'a file type' : 'file types'}:{' '}
              {p.updateTypes.map((kind, i) => (
                <Fragment key={kind}>
                  {i ? ', ' : ''}
                  <code>{kind}</code>
                </Fragment>
              ))}
              . Such files open with {p.name} only if no other plugin and no choice of yours is for them. To change that, use “Open with…” on one.
            </p>
          ) : null}
          {grants.length ? (
            <p className="al-help">
              Also, from its settings:{' '}
              {grants.map((g, i) => (
                <span key={g}>
                  {i ? ' and ' : ''}
                  <code>{g}</code>
                </span>
              ))}
              .
            </p>
          ) : null}
        </div>
      </section>
      <Log plugin={p.id} pluginName={p.name} linked={p.source.kind === 'linked'} api={env.api} />
      {node}
    </>
  )
}

/** Where a panel is: on one of the strips, a tab, or somewhere else in the window. */
export type PanelPlace = Zone | 'tab' | 'window'

const panelWords = (at: PanelPlace | null, project: string): string =>
  at === null
    ? `Closed in ${project}. Show brings it back.`
    : at === 'tab'
      ? `A tab in ${project}.`
      : at === 'window'
        ? `Open in ${project}.`
        : `Its button is ${at === 'bottom' ? 'at the bottom' : `on the ${at}`} of ${project}’s window.`

/** Where a plugin that comes with agentloft is on, and whether a project added later gets it. */
function everyWords(fresh: boolean, on: number, of: number): string {
  if (fresh) return on === of ? 'It comes with agentloft and is on in every project, new ones too.' : `On in ${on} of ${of} projects. A new project gets it too.`
  return on === 0 ? 'Turned off everywhere: a new project does not get it.' : `On in ${on} of ${of} projects. A new project does not get it.`
}

/** The guests row's words. Marked visible but still hidden: guests see a plugin only with the linked plugins it uses
 * (ADR 0031), so the row names those they cannot see, each a link to its page. */
function GuestsHelp({ held, plugins }: { held: readonly string[]; plugins: readonly PluginInfo[] }): ReactNode {
  if (!held.length) return 'Guests invited to see everything get its views as tabs, read only. Off until you turn it on.'
  const named = held.map((id, i) => {
    const other = plugins.find((x) => x.id === id)
    const sep = i === 0 ? '' : i === held.length - 1 ? ' and ' : ', '
    return (
      <Fragment key={id}>
        {sep}
        {other ? (
          <a
            href={`/settings/plugin/${encodeURIComponent(id)}`}
            onClick={(e) => {
              e.preventDefault()
              navigate({ page: 'settings', section: 'plugin', sub: id })
            }}
          >
            {other.name}
          </a>
        ) : (
          id
        )}
      </Fragment>
    )
  })
  return (
    <>
      Guests see it only when {named} {held.length === 1 ? 'is' : 'are'} shown to them too.
    </>
  )
}
