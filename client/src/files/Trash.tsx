// The question before something goes to the Trash. A plugin asked for it, with the person's click in its page; what goes is
// named here by agentloft, from the disk, and only the person's answer here moves it.

import type { TrashAskData } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { plain } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { parts } from './names.ts'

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

/** `by`: the plugin that asked, when it is not one of agentloft's own. */
export function TrashQuestion({ ask, by, onAnswer }: { ask: TrashAskData | null; by: string | null; onAnswer: (yes: boolean) => void }): ReactNode {
  const { dir, name } = parts(plain(ask?.path ?? '', LONG))
  return (
    <Dialog
      open={ask !== null}
      onClose={() => onAnswer(false)}
      title={`Move ${name} to the Trash?`}
      width={420}
      foot={
        <>
          <button type="button" data-autofocus onClick={() => onAnswer(false)}>
            Cancel
          </button>
          <button type="button" className="al-danger" onClick={() => onAnswer(true)}>
            Move to Trash
          </button>
        </>
      }
    >
      {ask ? (
        <div className="trash">
          {dir ? (
            <p>
              It is in <span className="at">{dir}</span>
            </p>
          ) : null}
          <p>{whatGoes(ask)}</p>
          {by ? <p className="al-muted">{`${by} asked for this.`}</p> : null}
        </div>
      ) : null}
    </Dialog>
  )
}
