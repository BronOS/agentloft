// "Agent and model…": one start with any agent, model and effort, without editing the New tab menu (or, ticked, adding
// it there too). An agent that cannot start here says why, with its way out (one not on the computer is installed from
// here, in the same words as everywhere); "Default" leaves the choice to the
// agent's own settings, so nothing is passed.

import type { AgentInfo, Launch, MenuEntry, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type ReactNode } from 'react'
import { newId } from '../ui/id.ts'
import { useApp, why } from '../context.ts'
import { useAgents } from '../main/agents.ts'
import { navigate } from '../router.ts'
import { effortsOf, STATE_WORDS } from './offers.ts'
import { Maker, Plan } from './install/Plan.tsx'
import { isMissing } from './install/state.ts'
import { AlsoApproves, useApproval } from './install/useApproval.tsx'
import { useInstall } from './install/useInstall.ts'
import { useComputer } from './install/words.ts'
import { ArmedButton } from '../ui/armed.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'

const DEFAULT = 'default'

export function StartDialog({
  project,
  onStart,
  onClose,
}: {
  project: ProjectInfo
  /** Starts it: the + menu's own way, so a bundled agent not approved yet is approved first. */
  onStart: (launch: Launch, agent: AgentInfo) => void
  onClose: () => void
}): ReactNode {
  const id = useId()
  const { session, model } = useApp()
  const agents = useAgents()
  const [picked, setPicked] = useState<string | null>(null)
  const [modelId, setModelId] = useState(DEFAULT)
  const [effort, setEffort] = useState(DEFAULT)
  const [keep, setKeep] = useState(false)
  const computer = useComputer()
  const { install, show } = useInstall(project)
  const [asking, setAsking] = useState(false)
  const list = agents ?? []
  const a = list.find((x) => x.id === picked) ?? list[0]
  const plugin = a ? model.plugins?.find((p) => p.id === a.plugin) : undefined
  // A plugin not installed yet (a bundled agent before its first start) is on everywhere once approved.
  const off = !!a && !!plugin && !plugin.on.includes(project.id)
  const busy = a?.installing
  const missing = !!a?.installer && !busy && isMissing(a)
  const known = !!a && a.state !== 'notInstalled' && !off && !missing && !busy
  const approval = useApproval(project, missing && a ? [a] : [])
  const models = known ? a.models : []
  const efforts = known ? effortsOf(a, modelId) : []
  const hasEffort = efforts.some((e) => e.id !== DEFAULT)

  const pick = (next: string) => {
    setPicked(next)
    setModelId(DEFAULT)
    setEffort(DEFAULT)
  }
  const pickModel = (next: string) => {
    setModelId(next)
    if (a && !effortsOf(a, next).some((e) => e.id === effort)) setEffort(DEFAULT)
  }

  const start = () => {
    if (!a || !known) return
    const launch: Launch = {
      kind: 'agent',
      agent: a.id,
      ...(modelId !== DEFAULT ? { model: modelId } : {}),
      ...(effort !== DEFAULT ? { effort } : {}),
    }
    if (keep && model.settings) {
      const label = [a.label, a.models.find((m) => m.id === modelId && m.id !== DEFAULT)?.label].filter(Boolean).join(' · ')
      const entry: MenuEntry = { id: newId(), label, launch, scope: 'all', place: 'tab' }
      session.call('settings.set', { key: 'newTabMenu', value: [...model.settings.newTabMenu, entry] }).then(
        () => toast(`Added “${label}” to the New tab menu`),
        (e: unknown) => toast(`Not added to the New tab menu: ${why(e)}`, { error: true }),
      )
    }
    onClose()
    onStart(launch, a)
  }

  const help = !a || !known ? null : hasEffort ? `Default is what ${a.label}’s own settings say.` : `${a.label} has no effort setting.`
  return (
    <Dialog
      open
      onClose={onClose}
      title="Start an agent"
      width={460}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          {missing && a ? (
            <ArmedButton
              key={approval.shown}
              disabled={asking || !computer || !approval.ready}
              onClick={async () => {
                setAsking(true)
                const yes = await approval.approve([a])
                if (yes.length && (await install(yes))) onClose()
                else setAsking(false)
              }}
            >
              Install {a.label}
            </ArmedButton>
          ) : busy && a ? (
            <button type="button" className="al-primary" disabled={busy.terminal === undefined} onClick={() => (onClose(), show(a))}>
              Show its tab
            </button>
          ) : (
            <button type="button" className="al-primary" disabled={!known} onClick={start}>
              {a?.state === 'notApproved' ? 'Start (asks first)…' : 'Start'}
            </button>
          )}
        </>
      }
    >
      <div className="al-field">
        <label htmlFor={`${id}-a`}>Agent</label>
        <select id={`${id}-a`} value={a?.id ?? ''} disabled={!agents} onChange={(e) => pick(e.target.value)}>
          {list.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
              {wordsOf(x)}
            </option>
          ))}
        </select>
      </div>
      {missing && a && computer ? (
        <>
          <p className="start-p">
            {a.label} is not installed on {computer.the} yet. You can install it from here.
          </p>
          <Plan agent={a} computer={computer} />
          <Maker agents={[a]}>
            <AlsoApproves agents={[a]} approval={approval} />
          </Maker>
        </>
      ) : missing ? null : busy && a ? (
        <p className="start-p">{busy.state === 'failed' ? `${a.label} was not installed. Its tab says why.` : `${a.label} is being installed.`}</p>
      ) : a?.state === 'notInstalled' ? (
        <Notice
          tone="warn"
          quiet
          title={`${a.label} is not installed on this computer`}
          actions={[{ label: 'Open Settings › Agents', onClick: () => (onClose(), navigate({ page: 'settings', section: 'agents', sub: a.id })) }]}
        >
          {a.note ?? 'agentloft did not find its program.'}
        </Notice>
      ) : off && a ? (
        <Notice
          tone="off"
          quiet
          title={`The ${a.label} plugin is off in ${project.name}`}
          actions={[
            {
              label: `Turn ${a.label} on here`,
              onClick: () =>
                void session.call('plugin.enable', { plugin: a.plugin, project: project.id, on: true }).catch((e: unknown) => toast(why(e), { error: true })),
            },
          ]}
        >
          Its agent cannot start here.
        </Notice>
      ) : a?.state === 'notSignedIn' ? (
        <p className="al-help">{`${a.label} is not signed in: it asks you in its tab.`}</p>
      ) : null}
      {missing || busy ? null : (
      <>
      <div className="start-two">
        <div className="al-field">
          <label htmlFor={`${id}-m`}>Model</label>
          <select id={`${id}-m`} value={modelId} disabled={!known} onChange={(e) => pickModel(e.target.value)}>
            <option value={DEFAULT}>Default</option>
            {models
              .filter((m) => m.id !== DEFAULT)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
          </select>
        </div>
        <div className="al-field">
          <label htmlFor={`${id}-e`}>Effort</label>
          <select id={`${id}-e`} value={effort} disabled={!known || !hasEffort} aria-describedby={help ? `${id}-h` : undefined} onChange={(e) => setEffort(e.target.value)}>
            <option value={DEFAULT}>Default</option>
            {efforts
              .filter((x) => x.id !== DEFAULT)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
          </select>
        </div>
      </div>
      {help ? (
        <p className="al-help" id={`${id}-h`}>
          {help} Its account and endpoint come from its own settings.
        </p>
      ) : null}
      <label className="check">
        <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Also add it to the New tab menu
      </label>
      </>
      )}
    </Dialog>
  )
}

/** What stands beside an agent's name in the list. */
function wordsOf(a: AgentInfo): string {
  const say = a.installing ? (a.installing.state === 'next' || a.installing.state === 'failed' ? 'not installed' : 'installing') : a.installer && isMissing(a) ? 'not installed' : STATE_WORDS[a.state]
  return say ? ` (${say})` : ''
}
