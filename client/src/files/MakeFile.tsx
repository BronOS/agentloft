// Two questions that come of a page of an opener's (ADR 0079): whether the file that a link leads to is made, and whether a
// picture that no act of the person's goes with is saved. What is asked about is named here, never by the page.

import { useState, type ReactNode } from 'react'
import { plainName } from '../context.ts'
import { asking } from '../ui/asking.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { useEnd } from './Taken.tsx'

/** `unasked`: it comes by itself, maybe as the person types elsewhere, so a key pressed as it appears must not say yes. */
function Question({ title, yes, unasked = false, signal, onAnswer, children }: { title: string; yes: string; unasked?: boolean; signal: AbortSignal; onAnswer: (yes: boolean) => void; children: ReactNode }): ReactNode {
  const [no] = useState(() => () => onAnswer(false))
  useEnd(signal, no)
  return (
    <Dialog
      open
      onClose={no}
      title={<span className="named">{title}</span>}
      width={440}
      foot={
        <>
          <button type="button" data-autofocus={unasked || undefined} onClick={no}>
            Cancel
          </button>
          <button type="button" className="al-primary" data-autofocus={!unasked || undefined} onClick={() => onAnswer(true)}>
            {yes}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{children}</p>
    </Dialog>
  )
}

/** `path`: the one the daemon would make, in the project. False also once `signal` ends the question. */
export const askToMake = (path: string, project: string, signal: AbortSignal): Promise<boolean> =>
  asking((answer) => (
    <Question title={`There is no ${plainName(path)}. Make it?`} yes="Make it" signal={signal} onAnswer={answer}>
      {`It is a new, empty file in ${plainName(project)}.`}
    </Question>
  ))

/** `who`: the plugin whose page it is; `file`: the name of the file it shows. */
export const askToSavePicture = (who: string, file: string, signal: AbortSignal): Promise<boolean> =>
  asking((answer) => (
    <Question title={`${who} wants to save a picture`} yes="Save" unasked signal={signal} onAnswer={answer}>
      {`It goes into the folder images beside ${plainName(file)}. Nothing there is written over.`}
    </Question>
  ))
