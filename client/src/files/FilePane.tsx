// An open file in this window (ADR 0055): what shows it is a file of its own, fetched when the first one opens. A guest
// sees that a file is open, and nothing of it.

import type { FileId } from '@agentloft/sdk/protocol.gen.ts'
import { lazy, Suspense, type ReactNode } from 'react'
import { useWin } from '../context.ts'
import type { Held } from './FileBar.tsx'
import { FileTrouble, GuestCard } from './FileCard.tsx'
import type { OwnersFile as Owners } from './OwnersFile.tsx'
import './files.css'

export interface PaneProps {
  file: FileId
  held?: Held
  titleId?: string | undefined
  /** In the bar, before its buttons. */
  extra?: ReactNode
  /** The person closes it here. */
  onClose?: () => void
}

/** A daemon updated meanwhile serves another one. */
const loadOwners = () =>
  import('./OwnersFile.tsx').then(
    (m) => ({ default: m.OwnersFile }),
    () => ({ default: FileGone as typeof Owners }),
  )
const OwnersFile = lazy(loadOwners)

export function FilePane({ file, ...rest }: PaneProps): ReactNode {
  const { files, guest } = useWin()
  const f = files.get(file)
  if (guest || !f)
    return (
      <div className="file" data-file={file}>
        <div className="fbody">{guest ? <GuestCard /> : <output className="vload">Opening the file…</output>}</div>
      </div>
    )
  return (
    <Suspense
      fallback={
        <div className="file" data-file={file}>
          <div className="fbar" />
          {/* It has the keys until the content has. */}
          <div className="fbody" tabIndex={-1}>
            <output className="vload">Opening the file…</output>
          </div>
        </div>
      }
    >
      <OwnersFile f={f} {...rest} />
    </Suspense>
  )
}

function FileGone({ f }: Parameters<typeof Owners>[0]): ReactNode {
  return (
    <div className="file" data-file={f.id}>
      <div className="fbody">
        <FileTrouble title="Files can’t be shown" actions={[{ label: 'Reload', primary: true, onClick: () => location.reload() }]}>
          agentloft was updated or stopped while this page was open.
        </FileTrouble>
      </div>
    </div>
  )
}
