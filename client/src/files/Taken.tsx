// What becomes of an upload's file whose name is taken, and whether a page may upload at all: two questions of an upload.

import type { TakenName } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { plainName } from '../context.ts'
import { ArmedButton } from '../ui/armed.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { parts } from './names.ts'

export type Choice = 'skip' | 'replace' | 'both'

/** Calls `end` once `signal` aborts: nobody waits for the answer any more. */
export function useEnd(signal: AbortSignal, end: () => void): void {
  useEffect(() => {
    if (signal.aborted) return end()
    signal.addEventListener('abort', end)
    return () => signal.removeEventListener('abort', end)
  }, [signal, end])
}

/** Closed without an answer, the upload is off. */
export function Taken({
  name,
  to,
  more,
  signal,
  onAnswer,
}: {
  name: TakenName
  to: string
  /** The taken names after this one. */
  more: number
  signal: AbortSignal
  onAnswer: (answer: { choice: Choice; all: boolean } | null) => void
}): ReactNode {
  const [all, setAll] = useState(false)
  const [none] = useState(() => () => onAnswer(null))
  useEnd(signal, none)
  const { dir, name: called } = parts(name.path)
  const on = (choice: Choice) => ({ onClick: () => onAnswer({ choice, all }) })
  // Its own folder in the upload, after the one they all go to; the project's own folder has only a name.
  const inside = dir === '' ? to : plainName(to.endsWith('/') ? `${to}${dir}` : dir)
  return (
    <Dialog
      open
      onClose={none}
      title={<span className="named">{`${plainName(called)} is in ${inside} already`}</span>}
      width={440}
      foot={
        <>
          <button type="button" {...on('skip')}>
            Skip
          </button>
          {name.replace ? (
            <ArmedButton quiet {...on('replace')}>
              Replace
            </ArmedButton>
          ) : null}
          <button type="button" className="al-primary" data-autofocus {...on('both')}>
            Keep both
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>
        {name.folder
          ? 'It is a file there, and the new one is a folder. Keep both gives the new folder another name.'
          : name.replace
            ? 'Keep both gives the new one another name.'
            : 'What is there is a folder or a link, so it cannot be replaced. Keep both gives the new one another name.'}
      </p>
      {more > 0 ? (
        <label className="taken-all">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          <span>{`The same for the other ${more === 1 ? 'one' : more.toLocaleString('en-US')}`}</span>
        </label>
      ) : null}
    </Dialog>
  )
}

/** A page asks for an upload with no click of the person's that this window knows of. */
export function Ask({ who, what, to, signal, onAnswer }: { who: string; what: string; to: string; signal: AbortSignal; onAnswer: (yes: boolean) => void }): ReactNode {
  const [no] = useState(() => () => onAnswer(false))
  useEnd(signal, no)
  return (
    <Dialog
      open
      onClose={no}
      title={`${who} wants to upload ${what}`}
      width={440}
      foot={
        <>
          <button type="button" data-autofocus onClick={no}>
            Cancel
          </button>
          <ArmedButton onClick={() => onAnswer(true)}>Upload</ArmedButton>
        </>
      }
    >
      <p style={{ margin: 0 }}>{`It goes to ${to}. Nothing there is written over without another question.`}</p>
    </Dialog>
  )
}
