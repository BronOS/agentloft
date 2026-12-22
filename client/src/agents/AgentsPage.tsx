// Settings › Agents: one row per agent the plugins offer. What its check found, Check again, and on or off in this
// project. No provider and no key field anywhere: each agent runs with its own settings and sign-in.

import type { ReactNode } from 'react'
import { Head, Switch } from '../settings/parts.tsx'
import { Icon, Notice } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import './agents.css'

/** An agent as the page shows it. `state` is the daemon's; one this window does not know reads as checking. */
export interface AgentRow {
  id: string
  label: string
  mark: string
  state: string
  /** Its plugin is on in this project. */
  on: boolean
  /** The agent's own version, as its check found it. */
  version: string | null
  /** What the check said, in the plugin's words, when it found something wrong. */
  note: string | null
  models: number
  plugin: { id: string; version: string; bundled: boolean; by: string | null }
}

export interface AgentsActs {
  check: (agent: string) => void
  /** Turning it off opens the confirmation first; the switch shows the daemon's answer, not the click. */
  setOn: (agent: string, on: boolean) => void
  approve: (agent: string) => void
  startToSignIn: (agent: string) => void
  showLog: (agent: string) => void
  pluginPage: (plugin: string) => void
  discover: () => void
}

type Tone = 'ok' | 'warn' | 'off' | 'info'
const CHIP_ICON: Record<Exclude<Tone, 'ok'>, IconName> = { warn: 'warn', off: 'power', info: 'info' }

function chip(a: AgentRow, project: string): { text: string; tone: Tone } {
  if (a.state === 'notApproved') return { text: 'Not approved yet', tone: 'info' }
  if (!a.on) return { text: `Off in ${project}`, tone: 'off' }
  switch (a.state) {
    case 'ready':
      return { text: 'Ready', tone: 'ok' }
    case 'notInstalled':
      return { text: 'Not installed', tone: 'warn' }
    case 'notSignedIn':
      return { text: 'Not signed in', tone: 'warn' }
    case 'failed':
      return { text: 'Check failed', tone: 'warn' }
    default:
      return { text: 'Checking…', tone: 'info' }
  }
}

function line(a: AgentRow): string {
  const v = a.version ?? ''
  if (a.state === 'notInstalled') return a.note ?? 'Not found on your PATH'
  if (a.state === 'notSignedIn') return [v, 'not signed in'].filter(Boolean).join(' · ')
  if (a.state === 'failed') return a.note ?? 'Its check did not finish'
  if (a.state === 'notApproved') return [v, 'asks at its first start'].filter(Boolean).join(' · ')
  return [v, 'signed in', `${a.models} ${a.models === 1 ? 'model' : 'models'}`].filter(Boolean).join(' · ')
}

function fix(a: AgentRow, project: string, acts: AgentsActs): ReactNode {
  const A = a.label
  if (a.state === 'notApproved')
    return (
      <Notice quiet tone="info" title={`${A} is bundled and not approved yet`} actions={[{ label: 'Review and approve…', onClick: () => acts.approve(a.id) }]}>
        It is in the + menu already. The first time you start it, you see what its plugin may do and approve it once.
      </Notice>
    )
  if (!a.on)
    return (
      <Notice quiet tone="off" title={`The ${A} plugin is off in ${project}`} actions={[{ label: `Turn ${A} on here`, primary: true, onClick: () => acts.setOn(a.id, true) }]}>
        Its agent cannot start here, and tabs it started keep running with no status.
      </Notice>
    )
  switch (a.state) {
    case 'notInstalled':
      return (
        <Notice quiet tone="warn" title={`${A} is not installed on this computer`} actions={[{ label: 'Check again', primary: true, onClick: () => acts.check(a.id) }]}>
          {/* The adapter's own words are the line under its name already. */}
          Install it the way {A} says, then Check again. Its entries stay in the + menu, saying “not installed”.
        </Notice>
      )
    case 'notSignedIn':
      return (
        <Notice
          quiet
          tone="warn"
          title={`${A} is not signed in`}
          actions={[
            { label: `Start ${A} to sign in`, primary: true, onClick: () => acts.startToSignIn(a.id) },
            { label: 'Check again', onClick: () => acts.check(a.id) },
          ]}
        >
          Start it, and it asks you to sign in in its own tab, as it would in a terminal. agentloft keeps no key for it.
        </Notice>
      )
    case 'failed':
      return (
        <Notice
          quiet
          tone="warn"
          title={`${A}’s check failed`}
          actions={[
            { label: 'Check again', primary: true, onClick: () => acts.check(a.id) },
            { label: 'Show log', ghost: true, onClick: () => acts.showLog(a.id) },
          ]}
        >
          Its plugin could not tell whether {A} is ready. You can still start it.
        </Notice>
      )
    default:
      return null
  }
}

function Row({ a, project, focus, acts }: { a: AgentRow; project: string; focus: boolean; acts: AgentsActs }) {
  const c = chip(a, project)
  const f = fix(a, project, acts)
  const by = a.plugin.bundled ? 'bundled with agentloft' : a.plugin.by ? `by ${a.plugin.by}` : 'from the index'
  const plugin = `${a.label} plugin${a.plugin.version ? ` ${a.plugin.version}` : ''}${a.plugin.bundled ? ', ' : ' '}${by}`
  return (
    <article className={`ag-row${focus ? ' focus' : ''}`} id={`ag-${a.id}`} aria-label={a.label} tabIndex={focus ? -1 : undefined}>
      <div className="dev-row">
        <span className="al-am lg" aria-hidden="true">
          {a.mark}
        </span>
        <div className="t">
          <b>{a.label}</b>
          <small>{line(a)}</small>
          <small>
            {plugin} ·{' '}
            <button type="button" className="al-small al-ghost ag-plink" onClick={() => acts.pluginPage(a.plugin.id)}>
              Plugin page
            </button>
          </small>
        </div>
        <span className="al-chip" data-tone={c.tone}>
          {c.tone === 'ok' ? <span className="al-st" data-st="waiting" aria-hidden="true" /> : <Icon name={CHIP_ICON[c.tone]} />}
          {c.text}
        </span>
        {/* Before its approval its plugin never runs, so there is nothing to check. */}
        {a.state === 'notApproved' ? null : (
          <button type="button" className="al-small" onClick={() => acts.check(a.id)}>
            Check again
          </button>
        )}
        {a.state === 'notApproved' ? null : (
          <span className="ag-on">
            <Switch
              id={`ag-on-${a.id}`}
              checked={a.on}
              aria-label={`${a.label}: on in ${project}`}
              // The switch shows the daemon's answer: turning off asks first, so the click alone changes nothing.
              onChange={(e) => acts.setOn(a.id, e.currentTarget.checked)}
            />
            <label htmlFor={`ag-on-${a.id}`}>On here</label>
          </span>
        )}
      </div>
      {f ? <div className="ag-fix">{f}</div> : null}
    </article>
  )
}

export function AgentsPage({ project, agents, focus, acts }: { project: string; agents: readonly AgentRow[]; focus?: string; acts: AgentsActs }): ReactNode {
  return (
    <>
      <Head
        title="Agents"
        sub="Each agent comes from a plugin, its adapter. It runs with its own settings and sign-in: the model you pick in an entry, everything else from there."
        right={
          <button type="button" onClick={acts.discover}>
            Get more agents
          </button>
        }
      />
      <div className="al-set-card ag-card">
        {agents.map((a) => (
          <Row key={a.id} a={a} project={project} focus={focus === a.id} acts={acts} />
        ))}
      </div>
      <p className="al-help ag-help">agentloft checks each agent when it starts, when you save its plugin’s settings and when you press Check again.</p>
    </>
  )
}
