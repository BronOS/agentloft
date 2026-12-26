// An open file in this window (ADR 0055): core's bar, and under it what shows the file. The pane stays while its file
// changes (the preview), and each change has a generation: what was read for one never shows under another's name.
// A guest sees that a file is open, and nothing of it.

import type { FileId, FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApp, useWin } from '../context.ts'
import { refusalWords } from '../main/actions.ts'
import { focus } from '../terminal/focus.ts'
import { readFile, type FileRead } from './bytes.ts'
import { FileBar, type Held } from './FileBar.tsx'
import { FileCard, FileTrouble, GuestCard } from './FileCard.tsx'
import { parts } from './names.ts'
import { PlainText } from './PlainText.tsx'
import { shownText, type ShownText } from './shownText.ts'
import './files.css'

/** The open file whose pane holds the keys now, if one does. */
export function fileWithKeys(): number | null {
  const f = document.activeElement?.closest<HTMLElement>('.file[data-file]')?.dataset.file
  return f === undefined ? null : Number(f)
}

/** Gives a file the keys, as the person's act here: they scroll what it shows. */
export function focusFile(file: FileId): void {
  // No terminal has them now: one drawn anew, as when another window closes this file, must not take them.
  focus.off()
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.file[data-file="${file}"] > .fbody`)?.focus({ preventScroll: true })))
}

interface PaneProps {
  file: FileId
  held?: Held
  titleId?: string | undefined
  /** In the bar, before its buttons. */
  extra?: ReactNode
  /** The person closes it here. */
  onClose?: () => void
}

export function FilePane({ file, ...rest }: PaneProps): ReactNode {
  const { files, guest } = useWin()
  const f = files.get(file)
  if (guest || !f)
    return (
      <div className="file" data-file={file}>
        <div className="fbody">{guest ? <GuestCard /> : <output className="vload">Opening the file…</output>}</div>
      </div>
    )
  return <OwnersFile f={f} {...rest} />
}

/** The file as it was last read for this generation of the pane; null until then. It is read again on a new connection,
 * and what is on show stays meanwhile. */
function useRead(f: FileInfo): { read: FileRead | null; live: boolean; again(): void } {
  const { session } = useApp()
  const live = useSyncExternalStore((changed) => session.onClient(changed), () => session.client)
  const [got, setGot] = useState<{ generation: number; read: FileRead } | null>(null)
  const [tries, setTries] = useState(0)
  const { id, generation } = f
  useEffect(() => {
    if (!live) return
    const ended = new AbortController()
    void readFile({ id, generation }, { call: (method, params) => session.call(method, params) }, ended.signal).then((read) => {
      if (ended.signal.aborted || read.kind === 'stale') return
      setGot((was) => (was?.generation === generation && same(was.read, read) ? was : { generation, read }))
    })
    return () => ended.abort()
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `tries` counts the person's "again"
  }, [session, live, id, generation, tries])
  // The person's "again" shows that it is being read, so the answer is seen and said even when it is the same one.
  const again = () => {
    setGot(null)
    setTries((n) => n + 1)
  }
  return { read: got?.generation === generation ? got.read : null, live: live !== null, again }
}

const same = (a: FileRead, b: FileRead) => 'is' in a && 'is' in b && a.kind === b.kind && a.is.revision === b.is.revision

function OwnersFile({ f, held = 'tab', titleId, extra, onClose }: { f: FileInfo } & Omit<PaneProps, 'file'>): ReactNode {
  const { actions } = useWin()
  const { read, live, again } = useRead(f)
  const { name } = parts(f.path)
  const box = useRef<HTMLDivElement>(null)
  const atId = useId()
  const shown = useMemo(() => (read?.kind === 'text' ? shownText(read.text) : null), [read])
  const lookAgain = () => {
    // The button goes with the notice; the pane keeps the keys.
    box.current?.focus({ preventScroll: true })
    again()
  }
  const close = () => {
    onClose?.()
    actions.closeFile(f.id)
  }
  return (
    // Keys that come into the file, by any way, are no terminal's.
    <div className="file" data-file={f.id} onFocus={() => focus.off()}>
      <FileBar f={f} is={read && 'is' in read ? read.is : null} cut={shown?.cut ?? null} held={held} titleId={titleId} extra={extra} onClose={onClose} />
      {/* The keys scroll it, so it takes them. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex, jsx-a11y/prefer-tag-over-role */}
      <div className="fbody" ref={box} role="group" tabIndex={0} aria-label={`${name}: content`} aria-describedby={shown && f.line ? atId : undefined} aria-busy={read === null}>
        {read === null ? <output className="vload">{live ? 'Opening the file…' : 'Connecting to agentloft…'}</output> : <Content f={f} read={read} shown={shown} atId={atId} again={lookAgain} close={close} />}
      </div>
    </div>
  )
}

/** What shows the file. No opener has a view yet, so core shows text itself, whichever opener the pane names. */
function Content({ f, read, shown, atId, again, close }: { f: FileInfo; read: FileRead; shown: ShownText | null; atId: string; again: () => void; close: () => void }): ReactNode {
  const { name } = parts(f.path)
  const closing = { label: 'Close it', ghost: true, onClick: close }
  switch (read.kind) {
    case 'text':
      return shown && <PlainText key={f.generation} shown={shown} line={f.line ?? null} atId={atId} />
    case 'other':
      return <FileCard name={name} size={read.is.size} />
    case 'gone':
      return (
        <FileTrouble title="This file is gone" actions={[{ label: 'Look again', primary: true, onClick: again }, closing]}>
          {f.path} was deleted, moved or renamed.
        </FileTrouble>
      )
    case 'restless':
      return (
        <FileTrouble title="This file keeps changing" actions={[{ label: 'Try again', primary: true, onClick: again }, closing]}>
          Something wrote to {name} each time it was read.
        </FileTrouble>
      )
    case 'failed':
      return (
        <FileTrouble title={`${name} can’t be shown`} actions={[{ label: 'Try again', primary: true, onClick: again }, closing]}>
          {refusalWords(read.error)}
        </FileTrouble>
      )
    case 'stale':
      return null
  }
}
