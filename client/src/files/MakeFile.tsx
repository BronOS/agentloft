// Two questions that come of a page of an opener's (ADR 0079): whether the file that a link leads to is made, and whether a
// picture that no act of the person's goes with is saved. What is asked about is named here, never by the page.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { plainName } from '../context.ts'
import { giveFrameFocus, hasKeys } from '../plugins/frameFocus.ts'
import { acts } from '../plugins/gesture.ts'
import { ArmedButton } from '../ui/armed.tsx'
import { asking } from '../ui/asking.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { exact } from '../ui/exact.ts'
import { useEnd } from './Taken.tsx'

/** Asks, and gives the page that had the keys them back. A browser does it only at times, and the window would then take it for the
 * page's own doing where the browser says nothing of a key pressed here (Safari), and in the end pause the page. */
async function ask<T>(question: (answer: (with_: T | Promise<T>) => void) => ReactNode): Promise<T> {
  const page = [...document.querySelectorAll<HTMLElement>('.vframe iframe[sandbox]')].find(hasKeys)
  try {
    return await asking(question)
  } finally {
    // The answer's click is none for that page.
    acts.spend()
    const at = document.activeElement
    // Not from where the person went meanwhile. Safari leaves them on the button of the closed dialog.
    if (page?.isConnected && (!at || at === page || at.matches('body, dialog:not([open]) *'))) giveFrameFocus(page)
  }
}

/** It may come as the person types, in the page or elsewhere, so a key pressed as it appears must not say yes. Nor a click: the
 * second of a double click on a link, or one that the page waited for. */
function Question({ title, yes, signal, onAnswer, children }: { title: string; yes: string; signal: AbortSignal; onAnswer: (yes: boolean) => void; children: ReactNode }): ReactNode {
  const [no] = useState(() => () => onAnswer(false))
  // From the yes on it stays until that is done, with no way out: a file that opened after the person left would surprise them.
  const [saidYes, setSaidYes] = useState(false)
  useEnd(signal, no)
  const said = useRef<HTMLParagraphElement>(null)
  // Escape, before the browser closes it: `ask` has to be there first. Not one in a dialog over it, nor in a file picker.
  useEffect(() => {
    const own = said.current!.closest('dialog')!
    own.addEventListener('cancel', no)
    return () => own.removeEventListener('cancel', no)
  }, [no])
  return (
    <Dialog
      open
      held={saidYes}
      onClose={no}
      title={<span className="named">{title}</span>}
      width={440}
      foot={
        <>
          <button type="button" data-autofocus disabled={saidYes} onClick={no}>
            Cancel
          </button>
          <ArmedButton
            disabled={saidYes}
            onClick={() => {
              setSaidYes(true)
              onAnswer(true)
            }}
          >
            {yes}
          </ArmedButton>
        </>
      }
    >
      <p ref={said} style={{ margin: 0 }}>
        {children}
      </p>
    </Dialog>
  )
}

/** `path`: the one the daemon would make, in the project. Null: a no, also once `signal` ends the question; else what `make` gives,
 * which a yes begins. The question stays until that is done: the click is still the person's act for the system's app, and the page,
 * which would count it for its own, has no keys. */
export function askToMake<T>(path: string, project: string, signal: AbortSignal, make: () => Promise<T>): Promise<T | null> {
  let making: Promise<T> | undefined
  return ask<T | null>((answer) => {
    const answered = (yes: boolean) => {
      // Its page may end meanwhile.
      if (making) return
      if (!yes) return answer(null)
      const done = (making = make())
      const end = () => answer(done)
      done.then(end, end)
    }
    return (
      <Question title={`There is no ${exact(path)}. Make it?`} yes="Make it" signal={signal} onAnswer={answered}>
        {`It is a new, empty file in ${plainName(project)}.`}
      </Question>
    )
  })
}

/** `who`: the plugin whose page it is; `file`: the name of the file it shows. */
export const askToSavePicture = (who: string, file: string, signal: AbortSignal): Promise<boolean> =>
  ask<boolean>((answer) => (
    <Question title={`${who} wants to save a picture`} yes="Save" signal={signal} onAnswer={answer}>
      {`It goes into the folder images beside ${plainName(file)}. Nothing there is written over.`}
    </Question>
  ))
