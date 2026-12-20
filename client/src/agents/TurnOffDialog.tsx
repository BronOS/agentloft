// Turning an agent's plugin off in a project: the agents it started keep running, unseen and sent nothing, and the
// texts waiting for them are dropped, their senders told. The dialog names both before anything changes.

import type { ReactNode } from 'react'
import { Dialog } from '../ui/dialog.tsx'
import { Notice, Status, type StatusName } from '../ui/kit.tsx'
import { STATUS_WORDS } from './status.ts'
import './agents.css'

export interface RunningAgent {
  terminal: number
  title: string
  status: StatusName
  model: string | null
}

/** Texts waiting for one agent tab, and who sent them. */
export interface DroppedTexts {
  title: string
  count: number
  from: readonly string[]
}

const names = (xs: readonly string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : (xs[0] ?? ''))

export function TurnOffDialog({
  agent,
  project,
  running,
  queued,
  onCancel,
  onConfirm,
}: {
  agent: string
  project: string
  running: readonly RunningAgent[]
  queued: readonly DroppedTexts[]
  onCancel: () => void
  onConfirm: () => void
}): ReactNode {
  const n = running.length
  return (
    <Dialog
      open
      onClose={onCancel}
      title={`Turn ${agent} off in ${project}?`}
      width={480}
      foot={
        <>
          <button type="button" data-autofocus onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="al-primary" onClick={onConfirm}>
            Turn off
          </button>
        </>
      }
    >
      <p className="ag-p">
        {n
          ? `${n} ${agent} ${n > 1 ? 'agents run' : 'agent runs'} here. They keep running, but agentloft no longer sees what they are doing and sends them nothing.`
          : `No ${agent} agent runs here.`}
      </p>
      {n ? (
        <ul className="ag-list">
          {running.map((t) => (
            <li key={t.terminal}>
              <Status st={t.status} label={STATUS_WORDS[t.status]} />
              <b>{t.title}</b>
              {t.model ? <small>{t.model}</small> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {queued.map((q) => (
        <Notice key={q.title} quiet tone="warn" title={`${q.count} ${q.count > 1 ? 'texts' : 'text'} waiting for “${q.title}” ${q.count > 1 ? 'are' : 'is'} dropped`}>
          {names(q.from)} sent {q.count > 1 ? 'them' : 'it'}; {names(q.from)} {q.from.length > 1 ? 'are' : 'is'} told it was not delivered.
        </Notice>
      ))}
      <p className="al-help ag-p">Its entries stay in the + menu, saying “off here”. Other projects are not changed.</p>
    </Dialog>
  )
}
