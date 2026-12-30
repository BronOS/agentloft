// Asked before closing several tabs at once (a group or a split): every one is named, the running commands said so.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Dialog } from '../ui/dialog.tsx'
import { busyName } from './dialogs.tsx'

const busy = (t: TabInfo) => t.kind === 'command' && t.state.kind === 'running'

export function CloseMany({ open, tabs, inShells, onClose, onYes }: { open: boolean; tabs: TabInfo[]; inShells: ReadonlyMap<number, string>; onClose: () => void; onYes: () => void }) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Close ${tabs.length} tabs?`}
      width={420}
      foot={
        <>
          <button type="button" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-primary al-danger" onClick={onYes}>
            Close all
          </button>
        </>
      }
    >
      <ul style={{ margin: 0, paddingInlineStart: 18 }}>
        {tabs.map((t) => (
          <li key={t.terminal}>
            {inShells.has(t.terminal) ? busyName(t, inShells) : t.title}
            {busy(t) || inShells.has(t.terminal) ? ': still running, closing ends it' : ''}
          </li>
        ))}
      </ul>
    </Dialog>
  )
}
