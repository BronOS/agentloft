// "Open with…" (docs/ux/screens/files.html): what can show this file here and now, this once or every file of its kind
// from now on. The daemon says which openers there are and which one opens such files today; the text the person typed
// goes along, since the window keeps it per file and not per opener.

import type { FileInfo, FileOpener, FilePlace, FilesOpenersResult } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useApp, useWin, why } from '../context.ts'
import { Dialog } from '../ui/dialog.tsx'
import { Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { documentsOf } from './documents.ts'
import type { Held } from './FileBar.tsx'
import { focusFile } from './keys.ts'
import { parts } from './names.ts'

const sameOpener = (a: FileOpener, b: FileOpener) => a.kind === b.kind && (a.kind !== 'plugin' || b.kind !== 'plugin' || (a.plugin === b.plugin && a.opener === b.opener))

/** The files a choice from now on is for. One that begins with a dot is an ending too: `.env` is also for prod.env. */
const kindWords = (kind: string) => (kind.startsWith('.') ? `${kind} files` : `files named ${kind}`)

export default function OpenWith({ f, held, onClose }: { f: FileInfo; held: Held; onClose: () => void }): ReactNode {
  const { session } = useApp()
  const { actions } = useWin()
  const { name } = parts(f.path)
  const form = useId()
  const [has, setHas] = useState<FilesOpenersResult | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [place, setPlace] = useState<FilePlace>(held === 'over' ? 'overlay' : 'tab')
  const [always, setAlways] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { id, generation } = f
  useEffect(() => {
    let ended = false
    session.call('files.openers', { file: id, generation }).then(
      (r) => ended || setHas(r),
      (e: unknown) => ended || setError(why(e)),
    )
    return () => void (ended = true)
  }, [session, id, generation])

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
  useEffect(() => {
    if (has) list.current?.querySelector<HTMLElement>('input:checked')?.focus()
  }, [has])

  // What shows it now, until the person picks another.
  const pick = picked ?? Math.max(0, has?.openers.findIndex((o) => sameOpener(o.opener, f.opener)) ?? 0)
  const chosen = has?.openers[pick]
  const kind = chosen?.kind
  const open = async () => {
    if (!chosen || busy) return
    setBusy(true)
    setError(null)
    try {
      await documentsOf(session).passing(f)
      if (closed.current) return
      await actions.openFileWith({ file: id, generation }, { opener: chosen.opener, place, always })
      if (always && kind) toast(`${kindWords(kind).replace(/^f/, 'F')} open with ${chosen.title} from now on`)
      if (closed.current) return
      close()
      // Also when the same opener shows it, whose page is there already.
      focusFile(id)
    } catch (e) {
      setError(why(e))
      setBusy(false)
    }
  }
  const none = has?.openers.length === 0
  return (
    <Dialog
      open
      onClose={end}
      title={`Open ${name} with`}
      width={460}
      foot={
        <>
          <button type="button" onClick={close}>
            {none ? 'Close' : 'Cancel'}
          </button>
          {none ? null : (
            <button type="submit" form={form} className="al-primary" disabled={!chosen || busy}>
              Open
            </button>
          )}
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
        ) : none ? (
          <p>No plugin that is on in this project opens this file.</p>
        ) : (
          <>
            <fieldset className="opts" ref={list}>
              <legend className="al-sr">Open with</legend>
              {has.openers.map((o, i) => (
                <label key={JSON.stringify(o.opener)}>
                  <input
                    type="radio"
                    name={`${form}o`}
                    checked={i === pick}
                    onChange={() => setPicked(i)}
                  />
                  <span>
                    {o.title}
                    <small>
                      {o.plugin === undefined ? 'Comes with agentloft' : `From the plugin ${o.plugin}`}
                      {o.kind !== undefined && sameOpener(o.opener, has.now) ? `, opens ${kindWords(o.kind)} now` : ''}
                    </small>
                  </span>
                </label>
              ))}
            </fieldset>
            <fieldset className="al-seg">
              <legend className="al-sr">Where</legend>
              {([['tab', held === 'cell' || held === 'panel' ? 'Here' : 'In a tab'], ['overlay', 'In an overlay']] as const).map(([v, words]) => (
                <label key={v}>
                  <input type="radio" name={`${form}w`} checked={place === v} onChange={() => setPlace(v)} />
                  {words}
                </label>
              ))}
            </fieldset>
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
