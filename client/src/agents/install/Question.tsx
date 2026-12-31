// An empty project on a computer with no agent: which ones does the person want? The command shows as soon as one is
// picked, so Install is the one click. It is the empty project's own content and covers nothing.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useId, useState, type ReactNode } from 'react'
import { ArmedButton } from '../../ui/armed.tsx'
import { Maker, Plan } from './Plan.tsx'
import { AlsoApproves, useApproval } from './useApproval.tsx'
import { useInstall } from './useInstall.ts'
import { useComputer } from './words.ts'
import './install.css'

export function Question({
  project,
  agents,
  onNotNow,
}: {
  project: ProjectInfo
  agents: readonly AgentInfo[]
  /** The person said not now. */
  onNotNow: () => void
  /** It cannot be shown (`lazyPart`). */
  onLater: () => void
}): ReactNode {
  const id = useId()
  const computer = useComputer()
  const { install } = useInstall(project)
  const [picked, setPicked] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const offered = agents.filter((a) => a.installer)
  const chosen = offered.filter((a) => picked.includes(a.id))
  const approval = useApproval(project, chosen)
  if (!computer) return null
  const go = async () => {
    setBusy(true)
    const yes = await approval.approve(chosen)
    if (yes.length) await install(yes)
    setBusy(false)
  }
  return (
    <div className="ai-scroll">
      <form
        className="ai-ask"
        aria-labelledby={`${id}-q`}
        onSubmit={(e) => {
          e.preventDefault()
          if (chosen.length && !busy) void go()
        }}
      >
        <h1 id={`${id}-q`}>Which agents do you want on {computer.the}?</h1>
        <p>agentloft runs coding agents in its tabs. {computer.The} has none yet.</p>
        <fieldset className="ai-picks" aria-labelledby={`${id}-q`}>
          {offered.map((a) => (
            <div key={a.id} className="ai-pick">
              <label>
                <input
                  type="checkbox"
                  name="agent"
                  value={a.id}
                  aria-label={a.label}
                  aria-describedby={`${id}-${a.id}`}
                  checked={picked.includes(a.id)}
                  onChange={(e) => setPicked(e.target.checked ? [...picked, a.id] : picked.filter((x) => x !== a.id))}
                />
                <span className="al-am lg" aria-hidden="true">
                  {a.mark}
                </span>
                <span>
                  <b>{a.label}</b>
                  <small id={`${id}-${a.id}`}>
                    by {a.installer!.by}. {a.installer!.account}
                  </small>
                </span>
              </label>
              {picked.includes(a.id) ? <Plan agent={a} computer={computer} /> : null}
            </div>
          ))}
        </fieldset>
        {chosen.length ? (
        <Maker agents={chosen}>
          <AlsoApproves agents={chosen} approval={approval} />
        </Maker>
      ) : null}
        <div className="ai-ends">
          {chosen.length ? null : (
            <span className="al-help" id={`${id}-why`}>
              Pick one or {offered.length > 2 ? 'more' : 'both'}. You see the exact command before it runs.
            </span>
          )}
          <button type="button" onClick={onNotNow}>
            Not now
          </button>
          {chosen.length ? (
            <ArmedButton type="submit" key={approval.shown} disabled={busy || !approval.ready}>
              {chosen.length === 1 ? `Install ${chosen[0]!.label}` : chosen.length === 2 && offered.length === 2 ? 'Install both' : `Install ${chosen.length} agents`}
            </ArmedButton>
          ) : (
            <button type="submit" className="al-primary" disabled aria-describedby={`${id}-why`}>
              Install
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
