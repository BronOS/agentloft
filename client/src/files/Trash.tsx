// The question before something goes to the Trash. A plugin asked for it, with the person's click in its page; what goes is
// named here by agentloft, from the disk, and only the person's answer here moves it.

import type { TrashAskData } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { plainName } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { parts } from './names.ts'

/** The most characters of the folder that are shown; of a longer one the end is, nearest to the name. */
const LONG = 400

const back = (it: string) => `You can put ${it} back from the Trash.`

/** What goes, in words. */
export function whatGoes({ kind, files, more }: Pick<TrashAskData, 'kind' | 'files' | 'more'>): string {
  if (kind === 'link') return `Only the link goes, not what it leads to. ${back('it')}`
  if (kind !== 'dir') return back('it')
  if (more) return `The folder and everything in it go, more than ${files.toLocaleString('en-US')} files. ${back('them')}`
  if (files === 0) return `The folder has no files in it. ${back('it')}`
  return `The folder and ${files === 1 ? 'the file in it' : `its ${files.toLocaleString('en-US')} files`} go. ${back('them')}`
}

/** `open`: while it is asked; `onClose`: the no. `by`: the plugin that asked, when it is not one of agentloft's own; `project`: the name of the project it is in, when that
 * is not the window's. */
export function TrashQuestion({ open, ask, by, project, onClose, onYes }: { open: boolean; ask: TrashAskData | null; by: string | null; project: string | null; onClose: () => void; onYes: () => void }): ReactNode {
  // The name first, and whole: it is what the person says yes to.
  const { dir: beneath, name: whole } = parts(ask?.path ?? '')
  const name = plainName(whole)
  const all = plainName(ask?.folder ? `${ask.folder.replace(/\/$/, '')}/${beneath}` : beneath)
  const dir = all.length > LONG ? `…${all.slice(-LONG)}` : all
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={<span className="named">{`Move ${name} to the Trash?`}</span>}
      width={420}
      foot={
        <>
          <button type="button" data-autofocus onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="al-danger" onClick={onYes}>
            Move to Trash
          </button>
        </>
      }
    >
      {ask ? (
        <div className="trash">
          {dir || project !== null ? (
            <p>
              {'It is in '}
              {dir ? <span className="at">{dir}</span> : null}
              {project === null ? null : `${dir ? ' in ' : ''}${project ? `the project ${project}` : 'another project'}, not in this one`}
            </p>
          ) : null}
          <p>{whatGoes(ask)}</p>
          {by ? <p className="al-muted">{`${by} asked for this.`}</p> : null}
        </div>
      ) : null}
    </Dialog>
  )
}
