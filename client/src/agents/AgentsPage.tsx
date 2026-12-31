// Settings › Agents: one row per agent the plugins offer. What its check found, Check again, and on or off in this
// project. No provider and no key field anywhere: each agent runs with its own settings and sign-in.

import type { ReactNode } from 'react'
import { Head, Switch } from '../settings/parts.tsx'
import { Icon, Notice } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import { CopyBox } from './install/Plan.tsx'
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
  /** One agentloft can install that is not on this computer, or is being installed; null for any other. */
  install?: { state: 'missing' | 'next' | 'running' | 'failed'; after: string | null; /** Why it failed. */ why: string } | null
  /** What it works better with on this computer. */
  advice?: { package: string; command: string } | null
  /** The line that puts it on the PATH of the person's own terminals. */
  pathLine?: string | null
  plugin: { id: string; version: string; bundled: boolean; by: string | null }
}

export interface AgentsActs {
  check: (agent: string) => void
  /** Turning it off opens the confirmation first; the switch shows the daemon's answer, not the click. */
  setOn: (agent: string, on: boolean) => void
  approve: (agent: string) => void
  startToSignIn: (agent: string) => void
  /** "Install…": shows the maker's command first. */
  install: (agent: string) => void
  /** Again, after one that failed. */
  again: (agent: string) => void
  showInstall: (agent: string) => void
  showLog: (agent: string) => void
  pluginPage: (plugin: string) => void
  discover: () => void
}

type Tone = 'ok' | 'warn' | 'off' | 'info'
const CHIP_ICON: Record<Exclude<Tone, 'ok'>, IconName> = { warn: 'warn', off: 'power', info: 'info' }

function chip(a: AgentRow, project: string): { text: string; tone: Tone; busy?: boolean } {
  switch (a.install?.state) {
    case 'missing':
      return { text: 'Not installed', tone: 'info' }
    case 'next':
      return { text: 'Installs next', tone: 'info' }
    case 'running':
      return { text: 'Installing…', tone: 'info', busy: true }
    case 'failed':
      return { text: 'Not installed', tone: 'warn' }
  }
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

function line(a: AgentRow, computer: string): string {
  const v = a.version ?? ''
  switch (a.install?.state) {
    case 'missing':
      return `Not on ${computer} yet`
    case 'next':
      return `After ${a.install.after ?? 'the other agent'}`
    case 'running':
      return 'Its installer runs in a tab'
    case 'failed':
      return 'Its installer did not end well'
  }
  if (a.state === 'notInstalled') return a.note ?? 'Not found on your PATH'
  if (a.state === 'notSignedIn') return [v, 'not signed in'].filter(Boolean).join(' · ')
  if (a.state === 'failed') return a.note ?? 'Its check did not finish'
  if (a.state === 'notApproved') return [v, 'asks at its first start'].filter(Boolean).join(' · ')
  return [v, 'signed in', `${a.models} ${a.models === 1 ? 'model' : 'models'}`].filter(Boolean).join(' · ')
}

function fix(a: AgentRow, project: string, computer: string, acts: AgentsActs): ReactNode {
  const A = a.label
  switch (a.install?.state) {
    case 'missing':
      return (
        <Notice quiet tone="info" icon="download" title={`${A} is not installed on ${computer}`} actions={[{ label: 'Install…', onClick: () => acts.install(a.id) }]}>
          Install it with its maker’s own command. You see the command first.
        </Notice>
      )
    case 'next':
      return null
    case 'running':
      return (
        <Notice quiet tone="info" title={`Installing ${A}`} actions={[{ label: 'Show the tab', onClick: () => acts.showInstall(a.id) }]}>
          When it ends, the agent opens in that tab and asks you to sign in.
        </Notice>
      )
    case 'failed':
      return (
        <Notice
          quiet
          tone="warn"
          title={`${A} was not installed`}
          actions={[
            { label: 'Show the tab', onClick: () => acts.showInstall(a.id) },
            { label: 'Try again', onClick: () => acts.again(a.id) },
          ]}
        >
          {a.install.why}
        </Notice>
      )
  }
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

function Row({ a, project, computer, focus, acts }: { a: AgentRow; project: string; computer: string; focus: boolean; acts: AgentsActs }) {
  const c = chip(a, project)
  const f = fix(a, project, computer, acts)
  // Before its approval its plugin never runs, and one not here has nothing to check: agentloft looks for it by itself.
  const checks = a.state !== 'notApproved' && !a.install
  const A = a.label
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
          <small>{line(a, computer)}</small>
          <small>
            {plugin} ·{' '}
            <button type="button" className="al-small al-ghost ag-plink" onClick={() => acts.pluginPage(a.plugin.id)}>
              Plugin page
            </button>
          </small>
        </div>
        <span className="al-chip" data-tone={c.tone}>
          {c.busy ? <span className="al-st" data-st="busy" aria-hidden="true" /> : c.tone === 'ok' ? <span className="al-st" data-st="waiting" aria-hidden="true" /> : <Icon name={CHIP_ICON[c.tone]} />}
          {c.text}
        </span>
        {checks ? (
          <button type="button" className="al-small" onClick={() => acts.check(a.id)}>
            Check again
          </button>
        ) : null}
        {checks ? (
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
        ) : null}
      </div>
      {f ? <div className="ag-fix">{f}</div> : null}
      {!a.install && a.advice ? (
        <div className="ag-fix">
          <Notice quiet tone="info" title={`Advice: install ${a.advice.package} on ${computer}`}>
            {A}’s sandbox works best with it on Linux. The command asks for the administrator password of {computer}.
          </Notice>
          <CopyBox text={a.advice.command} what="the command" />
        </div>
      ) : null}
      {!a.install && a.pathLine ? (
        <div className="ag-fix">
          <p className="al-help">In agentloft {A} works as it is. For a terminal of your own, add its folder to your PATH:</p>
          <CopyBox text={a.pathLine} what="the line for your PATH" />
        </div>
      ) : null}
    </article>
  )
}

export function AgentsPage({
  project,
  agents,
  computer = 'this computer',
  focus,
  acts,
}: {
  project: string
  agents: readonly AgentRow[]
  /** The daemon's computer: "studio". */
  computer?: string
  focus?: string
  acts: AgentsActs
}): ReactNode {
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
          <Row key={a.id} a={a} project={project} computer={computer} focus={focus === a.id} acts={acts} />
        ))}
      </div>
      <p className="al-help ag-help">agentloft looks for each agent by itself: at the start, and as soon as an install ends. It checks one again when you save its plugin’s settings and when you press Check again.</p>
    </>
  )
}
