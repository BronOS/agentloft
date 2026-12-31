// "Install…" from the + menu and from Settings: the same command and the same words as the question of an empty project.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState, type ReactNode } from 'react'
import { ArmedButton } from '../../ui/armed.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Maker, Plan } from './Plan.tsx'
import { useInstall } from './useInstall.ts'
import { useComputer } from './words.ts'

export function InstallDialog({ agent, project, onClose }: { agent: AgentInfo; project: ProjectInfo; onClose: () => void }): ReactNode {
  const computer = useComputer()
  const { install } = useInstall(project)
  const [busy, setBusy] = useState(false)
  if (!computer) return null
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Install ${agent.label} on ${computer.the}?`}
      width={480}
      foot={
        <>
          <button type="button" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <ArmedButton
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void install([agent]).then((done) => (done ? onClose() : setBusy(false)))
            }}
          >
            Install {agent.label}
          </ArmedButton>
        </>
      }
    >
      <Plan agent={agent} computer={computer} />
      <Maker agents={[agent]} />
    </Dialog>
  )
}
