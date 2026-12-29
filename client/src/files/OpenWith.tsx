// "Open with…" (docs/ux/screens/files.html): what can show this file here and now, this once or every file of its kind
// from now on. The daemon says which openers there are and which one opens such files today; the text the person typed
// goes along, since the window keeps it per file and not per opener. A command and the system's app read the file from
// the disk, so for them the text is saved first.

import type { FileInfo, FileOpener, FilePlace, FilesOpenersResult, OfferedOpener } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useApp, useWin, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { documentsOf } from './documents.ts'
import type { Held } from './FileBar.tsx'
import { focusFile } from './keys.ts'
import { ownOf, parts } from './names.ts'
import { fileCommand, kindWords, openerKey, typedCommand } from './openers.ts'
import { openInSystem } from './system.ts'

/** The file to open: a pane's, or one by its path (a command's tab). */
type OpenWithFile = Pick<FileInfo, 'project' | 'path'> & Partial<Pick<FileInfo, 'id' | 'generation' | 'opener'>>

/** Where an opener comes from, as the line under its name. */
const from = (o: OfferedOpener): string =>
  o.opener.kind === 'command' ? `Your command: ${typedCommand(o.opener.argv)}` : o.opener.kind === 'system' ? 'What this computer opens it with' : o.plugin === undefined ? 'Comes with agentloft' : `From the plugin ${o.plugin}`

/** The last choice of the list: a command not in it yet. */
const NEW = -1

export default function OpenWith({ f, held, onClose }: { f: OpenWithFile; held: Held; onClose: () => void }): ReactNode {
  const { session } = useApp()
  const { actions } = useWin()
  const { name } = parts(f.path)
  const form = useId()
  const [has, setHas] = useState<FilesOpenersResult | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [line, setLine] = useState('')
  const [wrong, setWrong] = useState<string | null>(null)
  const [place, setPlace] = useState<FilePlace>(held === 'over' ? 'overlay' : 'tab')
  const [always, setAlways] = useState(false)
  const [busy, setBusy] = useState(false)
  // A program would need it on the disk (ADR 0070).
  const own = ownOf(f.path) !== null
  const [error, setError] = useState<string | null>(null)
  const { id, generation, project, path } = f
  const [at] = useState(() => (id === undefined || generation === undefined ? { project, path } : { file: id, generation }))
  useEffect(() => {
    let ended = false
    session.call('files.openers', at).then(
      (r) => ended || setHas(r),
      (e: unknown) => ended || setError(why(e)),
    )
    return () => void (ended = true)
  }, [session, at])

  // Closed by the person while "Open" still waits: nothing is opened then.
  const closed = useRef(false)
  const end = () => {
    if (closed.current) return
    closed.current = true
    onClose()
  }
  // The dialog closes itself first, so the browser gives the keys back to where they were. Its event comes a moment later:
  // not waited for, since the person may ask again by then.
  const box = useRef<HTMLFormElement>(null)
  const close = () => {
    box.current?.closest('dialog')?.close()
    end()
  }

  // The list comes after the dialog: the keys go to what is chosen in it.
  const list = useRef<HTMLFieldSetElement>(null)
  const command = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (has) list.current?.querySelector<HTMLElement>('input:checked')?.focus()
  }, [has])

  // What shows it now, until the person picks another.
  const showing = openerKey(f.opener ?? has?.now ?? { kind: 'card' })
  // An app older than this page cannot open with the system's.
  const openers = (has?.openers ?? []).filter((o) => openInSystem || o.opener.kind !== 'system')
  const pick = picked ?? (openers.length === 0 && !own ? NEW : Math.max(0, openers.findIndex((o) => openerKey(o.opener) === showing)))
  const chosen = openers[pick]
  const kind = pick === NEW ? has?.kind : chosen?.kind
  const runs = pick === NEW || chosen?.opener.kind === 'command'
  const system = chosen?.opener.kind === 'system'

  /** What the person chose; null, and said why, when it is no command yet. */
  const choice = (): { opener: FileOpener; title: string } | null => {
    if (chosen) return chosen
    const split = fileCommand(line)
    if (split.ok) return { opener: { kind: 'command', argv: split.argv }, title: typedCommand(split.argv) }
    setWrong(split.error)
    command.current?.focus()
    return null
  }
  const open = async () => {
    if (!has || busy) return
    const what = choice()
    if (!what) return
    setBusy(true)
    setError(null)
    try {
      const docs = documentsOf(session)
      await docs.passing(f)
      if (closed.current) return
      const doc = docs.view(f)
      if ((runs || system) && (doc?.unsaved || doc?.conflict)) throw new Error(`What you typed in ${name} is not saved, and ${system ? 'the system’s app' : 'the command'} would not see it. Close this and look at the file first.`)
      const how = { opener: what.opener, place, always }
      if (system && openInSystem) {
        // It becomes the choice for its kind only once it did open.
        await openInSystem(project, path)
        if (always) await actions.openFileWith(at, how)
      } else await actions.openFileWith(at, how)
      if (always && kind) toast(`${kindWords(kind).replace(/^f/, 'F')} open with ${what.title} from now on`)
      if (closed.current) return
      close()
      // Also when the same opener shows it, whose page is there already.
      if (id !== undefined && !runs) focusFile(id)
    } catch (e) {
      setError(why(e))
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onClose={end}
      title={`Open ${name} with`}
      width={460}
      foot={
        <>
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" form={form} className="al-primary" disabled={!has || busy || (pick !== NEW && !chosen)}>
            Open
          </button>
        </>
      }
    >
      <form
        ref={box}
        id={form}
        className="openwith"
        onSubmit={(e) => {
          e.preventDefault()
          void open()
        }}
      >
        {has === null ? (
          error ? null : <output className="al-muted">Looking for what opens it…</output>
        ) : (
          <>
            {openers.length === 0 ? <p>No plugin that is on in this project opens this file.</p> : null}
            <fieldset className="opts" ref={list}>
              <legend className="al-sr">Open with</legend>
              {openers.map((o, i) => (
                <label key={openerKey(o.opener)}>
                  <input
                    type="radio"
                    name={`${form}o`}
                    checked={i === pick}
                    onChange={() => setPicked(i)}
                  />
                  <span>
                    {o.title}
                    <small>
                      {from(o)}
                      {o.kind !== undefined && openerKey(o.opener) === openerKey(has.now) ? `, opens ${kindWords(o.kind)} now` : ''}
                    </small>
                  </span>
                </label>
              ))}
              {own ? null : <div className="own">
                <label>
                  <input type="radio" name={`${form}o`} checked={pick === NEW} onChange={() => setPicked(NEW)} />
                  <span>A command</span>
                </label>
                <input
                  ref={command}
                  aria-label="Command"
                  placeholder="nvim {file}"
                  value={line}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoComplete="off"
                  aria-invalid={wrong !== null}
                  aria-describedby={wrong === null ? undefined : `${form}e`}
                  onChange={(e) => {
                    setLine(e.target.value)
                    setPicked(NEW)
                    setWrong(null)
                  }}
                />
              </div>}
            </fieldset>
            {wrong === null ? null : (
              <span className="al-error" id={`${form}e`} role="alert">
                {wrong}
              </span>
            )}
            {system ? null : (
              <fieldset className="al-seg">
                <legend className="al-sr">Where</legend>
                {([['tab', !runs && (held === 'cell' || held === 'panel') ? 'Here' : 'In a tab'], ['overlay', 'In an overlay']] as const).map(([v, words]) => (
                  <label key={v}>
                    <input type="radio" name={`${form}w`} checked={place === v} onChange={() => setPlace(v)} />
                    {words}
                  </label>
                ))}
              </fieldset>
            )}
            {kind === undefined ? null : (
              <label className="always">
                <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
                <span>{`Always open ${kindWords(kind)} this way`}</span>
              </label>
            )}
          </>
        )}
        {error ? (
          <Notice tone="error" title={has === null ? 'agentloft could not look' : 'It did not open'}>
            {error}
          </Notice>
        ) : null}
      </form>
    </Dialog>
  )
}
