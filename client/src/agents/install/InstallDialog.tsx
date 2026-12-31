// "Install…" from the + menu and from Settings: the same command and the same words as the question of an empty project.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState, type ReactNode } from 'react'
import { ArmedButton } from '../../ui/armed.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Maker, Plan } from './Plan.tsx'
import { AlsoApproves, useApproval } from './useApproval.tsx'
import { useInstall } from './useInstall.ts'
import { useComputer } from './words.ts'

export function InstallDialog({ agent, project, onClose }: { agent: AgentInfo; project: ProjectInfo; onClose: () => void }): ReactNode {
  const computer = useComputer()
  const { install } = useInstall(project)
  const [busy, setBusy] = useState(false)
  const approval = useApproval(project, [agent])
  if (!computer) return null
  const go = async () => {
    setBusy(true)
    const yes = await approval.approve([agent])
    if (yes.length && (await install(yes))) onClose()
    else setBusy(false)
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Install ${agent.label} on ${computer.the}?`}
      width={480}
      held={busy}
      foot={
        <>
          <button type="button" data-autofocus disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <ArmedButton key={approval.shown} disabled={busy || !approval.ready} onClick={() => void go()}>
            Install {agent.label}
          </ArmedButton>
        </>
      }
    >
      <Plan agent={agent} computer={computer} />
      <Maker agents={[agent]}>
        <AlsoApproves agents={[agent]} approval={approval} />
      </Maker>
    </Dialog>
  )
}
