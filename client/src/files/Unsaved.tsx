// What core says of a text that is not on the disk: the bar's word, the notice over the page with the person's choices,
// and the question before a pane closes. Nothing here decides for them (docs/ux/screens/files.html).

import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Dialog } from '../ui/dialog.tsx'
import { Notice, type NoticeAction } from '../ui/kit.tsx'
import type { Documents, DocView } from './documents.ts'
import { focusFile } from './keys.ts'
import { ownOf, parts, sizeWords } from './names.ts'
import { SHOW_ONLY, whyNot } from './saving.ts'

/** As the bar says it; a screen reader too. */
export const CHANGED = 'Changed on disk just now'

/** The bar's word. */
export function stateWords(doc: DocView | null, live: boolean): string {
  if (!doc) return ''
  if (doc.conflict || (doc.unsaved && doc.failed)) return 'Not saved'
  if (doc.unsaved) return live ? 'Editing…' : 'Not saved yet'
  return doc.said === 'saved' ? 'Saved' : doc.said === 'changed' ? CHANGED : ''
}

const LOOSE = 'This browser keeps no copy of it: copy your text before you close or reload the window.'
const when = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** A part of a file's pane that may go while it has the keys, as a notice whose trouble ends by itself: they stay with
 * the file, unless something else took them. */
export function useKeysStay(file: number) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = ref.current
    return () => {
      if (box?.contains(document.activeElement)) queueMicrotask(() => document.activeElement === document.body && focusFile(file))
    }
  }, [file])
  return ref
}

function Note({ file, children }: { file: number; children: ReactNode }): ReactNode {
  return (
    <div className="note" ref={useKeysStay(file)}>
      {children}
    </div>
  )
}

export function FileNotice({ f, doc, docs, live, compare, close, project, allow }: { f: FileInfo; doc: DocView; docs: Documents; live: boolean; compare: () => void; close: () => void; project: string; allow: (folder: string) => void }): ReactNode {
  const c = doc.conflict
  const loose = doc.loose ? LOOSE : null
  // Kept by a plugin: there is no disk to speak of, and only the plugin makes such a file.
  const own = ownOf(f.path)
  const say = (tone: 'warn' | 'error', title: string, text: readonly (string | null)[], actions: NoticeAction[]) => (
    <Note file={f.id}>
      <Notice tone={tone} title={title} actions={actions}>
        {text.filter((t) => t !== null).join(' ')}
      </Notice>
    </Note>
  )
  // The button goes with the notice: the keys go to the file.
  const then = (act: () => unknown) => () => {
    act()
    focusFile(f.id)
  }
  if (c === null) {
    if (doc.unsaved && doc.failed === SHOW_ONLY) {
      // Asked the first time the person types in a file from there, in words of its own.
      const folder = doc.base.is.showOnly ?? f.path.slice(0, f.path.lastIndexOf('/'))
      return say('warn', `Let ${project} change files in ${folder}?`, [`You allowed it to show files from there, not to change them. ${loose ?? 'Your text is kept here until you choose.'}`], [
        { label: 'Allow changes', primary: true, onClick: () => allow(folder) },
        { label: 'Undo my changes', onClick: then(() => docs.undo(f)) },
      ])
    }
    if (doc.unsaved && doc.failed) {
      return say('error', 'Your text is not saved', [doc.failed, loose ?? 'It is kept here.'], [
        { label: 'Try again', primary: true, onClick: then(() => docs.save(f)) },
        // One made anew goes over nothing.
        ...(doc.base.text === null ? [] : [{ label: 'Compare', onClick: compare }]),
      ])
    }
    return loose && !live ? say('warn', 'agentloft is not answering, and your text is not saved', [loose], []) : null
  }
  const second = c.other === null ? null : `A second text, written at the same moment, is beside it as ${c.other}.`
  const { disk } = c
  if (disk === 'gone') {
    return say('warn', 'This file is gone', [`${own?.name ?? f.path} was deleted${own ? '' : ', moved or renamed'}.`, second, loose ?? 'Your text is kept here until you choose.'], [
      ...(own ? [] : [{ label: 'Save it again', primary: true, onClick: then(() => docs.keepMine(f, 'gone')) }]),
      {
        label: 'Close without saving',
        onClick: () => {
          docs.answer(f, true)
          close()
        },
      },
    ])
  }
  const choices: NoticeAction[] = [
    ...(disk.text === null ? [] : [{ label: 'Compare', primary: true, onClick: compare }]),
    { label: 'Keep mine', onClick: then(() => docs.keepMine(f, disk)) },
    { label: own ? 'Take the saved one' : 'Take the one on disk', onClick: then(() => docs.take(f)) },
  ]
  if (c.draft !== null) {
    const since = disk.revision === doc.base.revision ? 'The file is as it was then.' : 'The file has changed on disk since.'
    return say('warn', 'Text you typed here was not saved', [`It is from ${when.format(c.draft)}. ${since}`, second, loose ?? 'Nothing is saved until you choose.'], choices)
  }
  return say('warn', disk.text === null ? 'This file is not text any more' : own ? 'This file was changed elsewhere while you were typing' : 'This file changed on disk while you were typing', ['Nothing was overwritten.', second, loose ?? 'Your text is kept here until you choose.'], choices)
}

/** An opener that writes cannot change this file: why. */
export function ReadOnly({ is, own }: { is: FilesReadResult; own: boolean }): ReactNode {
  if (is.readOnly === undefined || is.readOnly === 'notText') return null
  const big = is.readOnly === 'tooBig'
  return (
    <div className="note">
      <Notice title={big ? `Read only: this file is ${sizeWords(is.size)}` : 'Read only'} quiet>
        {big ? own ? 'A plugin’s own files over 512 KB open for reading.' : 'Files over 5 MB open for reading.' : whyNot(is.readOnly)}
      </Notice>
    </div>
  )
}

/** The person closes a pane whose text could not be saved. */
export function CloseUnsaved({ f, doc, docs, close }: { f: FileInfo; doc: DocView; docs: Documents; close: () => void }): ReactNode {
  const { name } = parts(f.path)
  const c = doc.conflict
  const why = c === null ? (doc.failed ?? 'agentloft is not answering.') : c.disk === 'gone' ? 'The file is gone.' : c.draft !== null ? 'You have not chosen between it and the saved one.' : 'The file was changed elsewhere while you were typing.'
  return (
    <Dialog
      open={doc.asking}
      onClose={() => docs.answer(f, false)}
      title={`Close ${name} without saving?`}
      width={440}
      foot={
        <>
          <button
            type="button"
            className="al-danger"
            style={{ marginRight: 'auto' }}
            onClick={() => {
              docs.answer(f, true)
              close()
            }}
          >
            Close without saving
          </button>
          <button type="button" className="al-primary" data-autofocus onClick={() => docs.answer(f, false)}>
            Go back to it
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{`Your text in ${name} is not saved. ${why} Closing it now loses your text.`}</p>
    </Dialog>
  )
}
