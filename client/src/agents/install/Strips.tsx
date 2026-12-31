// Above a tab: how its install goes, and beside an agent's own sign-in the steps through it. The program's own words stay
// below, untouched; agentloft reads none of them.

import type { AgentInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { useApp, why, WinContext } from '../../context.ts'
import { useAgents } from '../../main/agents.ts'
import { focusTerminal } from '../../terminal/TerminalView.tsx'
import type { IconName } from '../../ui/icons.ts'
import { Icon, type NoticeAction, type Tone } from '../../ui/kit.tsx'
import { toast } from '../../ui/toast.tsx'
import { readiness } from '../readiness.ts'
import { useAgentStart } from '../useAgentStart.tsx'
import { CopyBox } from './Plan.tsx'
import { hide, isHidden, namesOf, waiting, type Said } from './state.ts'
import { useInstall } from './useInstall.ts'
import { reason, signInSteps, useComputer } from './words.ts'
import './install.css'

const ICON: Record<Tone, IconName> = { warn: 'warn', error: 'warn', ok: 'check', off: 'power', info: 'info' }

export interface StripProps {
  tone: Tone
  icon?: IconName
  /** Something runs: a mark that turns in place of the icon. */
  busy?: boolean
  title: string
  text?: ReactNode
  steps?: ReactNode[][]
  command?: { text: string; what: string }
  actions?: NoticeAction[]
  onHide?: () => void
}

export function Strip({ tone, icon, busy, title, text, steps, command, actions = [], onHide }: StripProps): ReactNode {
  return (
    <div className="al-notice ai-strip" data-tone={tone}>
      {busy ? <span className="al-st" data-st="busy" aria-hidden="true" /> : <Icon name={icon ?? ICON[tone]} />}
      <div className="al-notice-text">
        <b>{title}</b>
        {text ? <span>{text}</span> : null}
        {steps ? (
          <ol>
            {steps.map((s, i) => (
              <li key={i}>
                {s.map((part, j) => (
                  <span key={j}>{part}</span>
                ))}
              </li>
            ))}
          </ol>
        ) : null}
        {command ? <CopyBox text={command.text} what={command.what} /> : null}
        {actions.length ? (
          <div className="al-notice-actions">
            {actions.map((a) => (
              <button key={a.label} type="button" className={`al-small${a.primary ? ' al-primary' : ''}`} onClick={a.onClick}>
                {a.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {onHide ? (
        <button type="button" className="al-ghost al-small al-icon ai-hide" aria-label={`Hide: ${title}`} onClick={onHide}>
          <Icon name="close" />
        </button>
      ) : null}
    </div>
  )
}

/** The sign-in steps the person hid, by the tab and its run. */
const stepsHidden = new Set<string>()

export function Strips({ tab, said }: { tab: TabInfo; said: Said }): ReactNode {
  const { session, model } = useApp()
  const win = useContext(WinContext)
  const agents = useAgents()
  const computer = useComputer()
  const project = win?.project ?? null
  const { install } = useInstall(project)
  const start = useAgentStart(project)
  const [, again] = useState(0)
  const { agent: a } = said
  const N = a.label
  const job = said.install ? a.installing : undefined
  const words = !computer ? '' : job ? told(a, computer.the) : said.signIn ? `${N} asks you to sign in` : ''
  if (!computer) return null

  const hidden = (what: () => void) => () => {
    what()
    again((n) => n + 1)
    focusTerminal(tab.terminal)
  }
  const next = waiting(agents)
  const nx = next.length ? namesOf(next) : null
  const strips: StripProps[] = []
  if (job?.state === 'running')
    strips.push({
      tone: 'info',
      busy: true,
      title: `Installing ${N} on ${computer.the}`,
      text: `${job.slow ? 'Its own installer still runs, for more than ten minutes now. A slow connection can take that long. Closing this tab stops it.' : 'Its own installer runs below.'} When it ends, ${N} opens here by itself.${nx ? ` ${nx} ${next.length > 1 ? 'are' : 'is'} next, in a tab of ${next.length > 1 ? 'their' : 'its'} own.` : ''}`,
    })
  if (job?.state === 'installed') {
    const on = model.plugins?.some((p) => p.id === a.plugin && p.on.includes(tab.project))
    const opens = () => void install([a])
    const turnOn = () =>
      a.state === 'notApproved'
        ? start.choose(a, readiness({ state: a.state }, true), opens)
        : void session.call('plugin.enable', { plugin: a.plugin, project: tab.project, on: true }).then(opens, (e: unknown) => toast(why(e), { error: true }))
    strips.push(
      on
        ? { tone: 'ok', title: `${N} is installed`, text: 'agentloft found it in ~/.local/bin. You need not change your PATH. It opens here now.' }
        : {
            tone: 'ok',
            title: `${N} is installed`,
            text: 'agentloft’s plugin for it is not on in this project, so it does not open yet.',
            actions: [{ label: `Start ${N}`, primary: true, onClick: turnOn }],
          },
    )
  }
  if (job?.state === 'failed') {
    const instead: NoticeAction[] = nx ? [{ label: `Install ${nx} instead`, onClick: () => void install(next) }] : []
    strips.push(
      job.trouble === 'notFound'
        ? {
            tone: 'warn',
            title: `The installer ended, but ${N} was not found`,
            text: 'agentloft looked in your PATH and in ~/.local/bin. The installer’s words below may name another folder: add that folder to your PATH. agentloft goes on looking while this tab is open.',
            actions: [{ label: 'Open a shell', onClick: () => void win?.actions.open({ kind: 'shell' }) }, { label: 'Install again', onClick: () => void install([a]) }, ...instead],
          }
        : {
            tone: 'error',
            title: `${N} was not installed`,
            text: `${reason(a, computer)}${nx ? ` ${nx} ${next.length > 1 ? 'have' : 'has'} not started yet.` : ''}`,
            ...(job.help ? { command: { text: job.help, what: 'the command' } } : {}),
            actions: [{ label: 'Try again', primary: true, onClick: () => void install([a]) }, ...instead],
          },
    )
  }
  const run = `${tab.terminal}/${tab.run}`
  if (said.signIn && !stepsHidden.has(run)) {
    const phone = !!win?.panels.phone && matchMedia('(pointer: coarse)').matches
    strips.push({
      tone: 'info',
      icon: 'key',
      title: `Sign in to ${N}, on its own screen below`,
      steps: signInSteps(a.id, computer.far, phone, (w) => <b>{w}</b>),
      onHide: hidden(() => stepsHidden.add(run)),
    })
  }
  // Asked again here: `said` is what stood when the pane was last drawn, before the person hid one.
  if (said.advice && a.advice && !isHidden(`advice ${a.id}`))
    strips.push({
      tone: 'info',
      title: `Advice: install ${a.advice.package} on ${computer.the}`,
      text: `${N} runs its commands in a sandbox, and on Linux that works best with the package ${a.advice.package}. ${N} starts without it too. The command asks for the administrator password of ${computer.the}.`,
      command: { text: a.advice.command, what: 'the command' },
      onHide: hidden(() => hide(`advice ${a.id}`)),
    })
  if (said.path && a.pathLine && !isHidden('path'))
    strips.push({
      tone: 'info',
      title: `To use ${a.installer?.program} outside agentloft too`,
      text: 'In agentloft it works as it is. For a terminal of your own, add its folder to your PATH:',
      command: { text: a.pathLine, what: 'the line for your PATH' },
      onHide: hidden(() => hide('path')),
    })
  return (
    <>
      {strips.length ? (
        <div className="tstrips">
          {strips.map((s) => (
            <Strip key={s.title} {...s} />
          ))}
        </div>
      ) : null}
      <Told words={words} />
      {start.node}
    </>
  )
}

function told(a: AgentInfo, the: string): string {
  switch (a.installing?.state) {
    case 'running':
      return `Installing ${a.label} on ${the}`
    case 'installed':
      return `${a.label} is installed`
    case 'failed':
      return a.installing.trouble === 'notFound' ? `${a.label} was not found after its install` : `${a.label} was not installed`
    default:
      return ''
  }
}

/** Says how it goes, once the region is there to be heard. */
function Told({ words }: { words: string }): ReactNode {
  const [said, setSaid] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setSaid(words), 100)
    return () => clearTimeout(t)
  }, [words])
  return (
    <output className="al-sr" aria-live="polite">
      {said}
    </output>
  )
}
