// The folders outside a project it may show files from, in the Browser and in a file's pane, and which of them it may
// change files in; each with Take back.

import type { AllowedFolder, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../context.ts'
import { refusalWords } from '../main/actions.ts'
import { Dialog } from '../ui/dialog.tsx'
import { toast } from '../ui/toast.tsx'
import './browser.css'

export function Folders({ project, onClose }: { project: Pick<ProjectInfo, 'id' | 'name'>; onClose: () => void }): ReactNode {
  const { session } = useApp()
  const [list, setList] = useState<readonly AllowedFolder[] | null>(null)
  useEffect(() => {
    let on = true
    session.call('folders.allowed', { project: project.id }).then(
      (r) => on && setList(r.folders),
      (e: unknown) => {
        if (!on) return
        toast(refusalWords(e), { error: true })
        onClose()
      },
    )
    return () => {
      on = false
    }
  }, [session, project.id, onClose])
  const takeBack = (folder: string) =>
    session.call('folders.forget', { project: project.id, folder }).then(
      () => setList((l) => l?.filter((f) => f.folder !== folder) ?? null),
      (e: unknown) => toast(refusalWords(e), { error: true }),
    )
  // Out of the frame layer: that is out of reach while a dialog is open, and would take this one with it.
  return createPortal(
    <Dialog open onClose={onClose} title={`Folders ${project.name} may show`} width={480}>
      <p style={{ marginTop: 0 }}>Besides its own folder, {project.name} can show files from these. It changes files only where it says so.</p>
      {list === null ? null : list.length ? (
        <ul className="br-folders">
          {list.map(({ folder, change }) => (
            <li key={folder}>
              <span>
                <code>{folder}</code>
                <small className="al-muted">{change ? 'Shows and changes files' : 'Shows files'}</small>
              </span>
              <button type="button" className="al-small" aria-label={`Take back ${folder}`} onClick={() => void takeBack(folder)}>
                Take back
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="al-muted">No other folder. agentloft asks when you or an agent open a file from one.</p>
      )}
    </Dialog>,
    document.body,
  )
}
