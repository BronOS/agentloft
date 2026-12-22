// The folders outside the project its pages may load files from, each with Take back.

import type { ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp, useWin } from '../context.ts'
import { refusalWords } from '../main/actions.ts'
import { Dialog } from '../ui/dialog.tsx'

export function Folders({ project, onClose }: { project: ProjectInfo; onClose: () => void }): ReactNode {
  const { session } = useApp()
  const { notice } = useWin()
  const [list, setList] = useState<readonly string[] | null>(null)
  useEffect(() => {
    let on = true
    session.call('browser.folders', { project: project.id }).then(
      (r) => on && setList(r.folders),
      (e: unknown) => {
        if (!on) return
        notice(refusalWords(e), { error: true })
        onClose()
      },
    )
    return () => {
      on = false
    }
  }, [session, project.id, notice, onClose])
  const takeBack = (folder: string) =>
    session.call('browser.forgetFolder', { project: project.id, folder }).then(
      () => setList((l) => l?.filter((f) => f !== folder) ?? null),
      (e: unknown) => notice(refusalWords(e), { error: true }),
    )
  // Out of the frame layer: that is out of reach while a dialog is open, and would take this one with it.
  return createPortal(
    <Dialog open onClose={onClose} title={`Folders ${project.name} may show`} width={480}>
      <p style={{ marginTop: 0 }}>Besides its own folder, pages in {project.name} can load files from:</p>
      {list === null ? null : list.length ? (
        <ul className="br-folders">
          {list.map((f) => (
            <li key={f}>
              <code>{f}</code>
              <button type="button" className="al-small" aria-label={`Take back ${f}`} onClick={() => void takeBack(f)}>
                Take back
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="al-muted">No other folder. agentloft asks when an agent wants to show a file from one.</p>
      )}
    </Dialog>,
    document.body,
  )
}
