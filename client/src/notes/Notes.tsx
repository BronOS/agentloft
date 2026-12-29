// The person's notes, from docs/ux/screens/file-notes.html: the bar's Notes and Send, the list beside the text, and over
// the text the button for what is selected and the field a note is written in. All of it is core's: the page under it
// only marks the text.

import { keyOf } from '@agentloft/sdk/keymap.ts'
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { where } from '../keys.ts'
import type { PageBox } from '../plugins/pageFile.ts'
import { AgentMark, Icon, Notice } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import type { Desk } from './desk.ts'
import type { Sending } from './sending.tsx'
import { count, type Note } from './store.ts'
import './notes.css'

/** The most characters of one note. */
const MAX_NOTE = 8000
/** How long a card the person asked for stands out. */
const FLASH_MS = 900

const useView = (desk: Desk) => useSyncExternalStore(desk.subscribe, desk.view)
const useNotes = (desk: Desk) => useSyncExternalStore(desk.subscribe, desk.notes)

/** Enter adds it, but not one that ends an input method's word. */
const isEnter = (e: KeyboardEvent) => e.key === 'Enter' && !e.shiftKey
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229
const withMain = (e: KeyboardEvent) => e.metaKey || e.ctrlKey

/** ⌘Enter as this device writes it. */
const sendKey = () => (where().mac ? '⌘Enter' : 'Ctrl+Enter')

// ---- the bar ---------------------------------------------------------------------------------------------------------

export function NotesBar({ desk, listId, sending }: { desk: Desk; listId: string; sending: Sending }): ReactNode {
  const v = useView(desk)
  const n = count(useNotes(desk))
  const key = keyOf('fileNotes', where())
  const { to } = sending
  /** Whom the button named as it was pressed down: that may change before it is let go. */
  const seen = useRef<string | null | undefined>(undefined)
  const words = to?.words ?? 'Send to…'
  const ready = n > 0 || sending.bare
  const off = ready && !sending.busy ? undefined : true
  return (
    <>
      <button
        type="button"
        className="al-ghost al-small notes-btn"
        aria-expanded={v.panel}
        aria-controls={listId}
        title={`Notes for the agent${key ? ` (${key})` : ''}`}
        onClick={() => (v.panel ? desk.closePanel() : desk.openPanel(n === 0))}
      >
        <Icon name="note" />
        {n ? `Notes ${n}` : 'Notes'}
      </button>
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- two buttons that act as one, not a form's fieldset */}
      <div className="splitb" role="group" aria-label={sending.bare ? `Send the ${desk.subject.kind}` : 'Send the notes'}>
        <button type="button" className="al-primary main" title={!ready ? 'Write a note first' : to && sending.bare ? `${words} (${sendKey()} in the notes)` : words} aria-disabled={off} onPointerDown={() => (seen.current = to?.key ?? null)} onClick={(e) => sending.press(e.detail ? seen.current : undefined)}>
          <Icon name="send" />
          {to ? <AgentMark glyph={to.mark} /> : null}
          <span className="lbl">{words}</span>
        </button>
        <button type="button" className="al-primary more" ref={sending.more} aria-label="Choose where to send" aria-haspopup="dialog" title={ready ? 'Choose where to send' : 'Write a note first'} aria-disabled={off} onClick={sending.pick}>
          <Icon name="chev" />
        </button>
      </div>
      {sending.picker}
    </>
  )
}

export function NotesTrouble({ desk, sending }: { desk: Desk; sending: Sending }): ReactNode {
  const { trouble } = useView(desk)
  if (!trouble) return null
  return (
    <div className="note">
      <Notice tone="warn" title={trouble.title} actions={trouble.another ? [{ label: 'Choose another…', onClick: sending.pick }] : []}>
        {trouble.text}
      </Notice>
    </div>
  )
}

// ---- the list ----------------------------------------------------------------------------------------------------------

/** The text and its notes, side by side: the notes never cover it. `toText` gives the text the keys. */
export function WithNotes({ desk, listId, toText, sending, children }: { desk: Desk; listId: string; toText: () => void; sending: Sending; children: ReactNode }): ReactNode {
  const v = useView(desk)
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the key that sends, wherever in core's own parts the keys are
    <div
      className="fwith"
      ref={setBox}
      data-notes={v.panel ? 'open' : undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && e.target instanceof HTMLTextAreaElement) {
          // Out of a field, not out of the overlay.
          e.preventDefault()
          e.stopPropagation()
          return toText()
        }
        if (e.key !== 'Enter' || !withMain(e) || composing(e)) return
        e.preventDefault()
        sending.key()
      }}
    >
      {children}
      <NotesList desk={desk} id={listId} shown={v.panel} takes={v.takes} />
      {box ? <Over desk={desk} toText={toText} within={box} sendAll={sending.key} /> : null}
    </div>
  )
}

function NotesList({ desk, id, shown, takes }: { desk: Desk; id: string; shown: boolean; takes: boolean }): ReactNode {
  const v = useView(desk)
  const now = useNotes(desk)
  const { kind, hints } = desk.subject
  const whole = useRef<HTMLTextAreaElement>(null)
  const field = useId()
  const asked = useRef(v.whole)
  useEffect(() => {
    if (v.whole === asked.current) return
    asked.current = v.whole
    whole.current?.focus()
  }, [v.whole])
  return (
    <aside className="notes" id={id} aria-label="Notes" hidden={!shown}>
      <div className="nh">
        <b>Notes</b>
        <button type="button" className="al-ghost al-icon al-small" aria-label="Hide the notes" title="Hide the notes" onClick={() => desk.closePanel()}>
          <Icon name="close" />
        </button>
      </div>
      <div className="cards">
        {now.notes.length ? (
          now.notes.map((n, i) => <Card key={n.id} desk={desk} n={n} i={i} look={v.look?.id === n.id ? v.look.n : 0} takes={takes} />)
        ) : (
          <p className="empty">{takes ? `Select text in the ${kind} to add a note about it.` : `What shows this ${kind} marks no text. Say something about all of it below.`}</p>
        )}
      </div>
      <div className="whole">
        <label htmlFor={field}>On the whole {kind}</label>
        <textarea id={field} ref={whole} value={now.whole} maxLength={MAX_NOTE} placeholder={hints.whole} aria-describedby={`${field}-h`} onChange={(e) => desk.setWhole(e.target.value)} />
        <small id={`${field}-h`}>It goes with Send, together with the notes above.</small>
      </div>
    </aside>
  )
}

function Card({ desk, n, i, look, takes }: { desk: Desk; n: Note; i: number; look: number; takes: boolean }): ReactNode {
  const { kind } = desk.subject
  const card = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  // Looked at: in sight, and it stands out for a moment.
  useEffect(() => {
    const el = card.current
    if (!look || !el) return
    el.scrollIntoView?.({ block: 'nearest' })
    el.classList.add('flash')
    const timer = setTimeout(() => el.classList.remove('flash'), FLASH_MS)
    return () => {
      clearTimeout(timer)
      el.classList.remove('flash')
    }
  }, [look])
  const remove = () => {
    const back = desk.remove(n.id)
    toast('Note removed', { act: { label: 'Undo', run: back } })
  }
  return (
    <div className="card" ref={card}>
      <div className="top">
        <span className="num">{i + 1}</span>
        <span className="ln">{n.gone ? `This text is gone from the ${kind}` : desk.subject.at(n.on)}</span>
        <button type="button" className="al-ghost al-icon" aria-label={`Edit note ${i + 1}`} title="Edit" onClick={() => setEditing(true)}>
          <Icon name="pen" />
        </button>
        <button type="button" className="al-ghost al-icon" aria-label={`Remove note ${i + 1}`} title="Remove" onClick={remove}>
          <Icon name="trash" />
        </button>
      </div>
      {n.gone || !takes ? (
        <div className={`q${n.gone ? ' lost' : ''}`}>{n.on.quote}</div>
      ) : (
        <button type="button" className="q" title={`Show it in the ${kind}`} onClick={() => desk.look(n.id, true)}>
          {n.on.quote}
        </button>
      )}
      {editing ? <EditNote label={`Note ${i + 1}`} text={n.text} done={(text) => (setEditing(false), text !== null && desk.edit(n.id, text))} /> : <p>{n.text}</p>}
    </div>
  )
}

/** `done` hears the text once, or null when the person gave it up. */
function EditNote({ label, text, done }: { label: string; text: string; done: (text: string | null) => void }): ReactNode {
  const [now, setNow] = useState(text)
  const field = useRef<HTMLTextAreaElement>(null)
  const over = useRef(false)
  const end = (x: string | null) => {
    if (over.current) return
    over.current = true
    done(x)
  }
  useEffect(() => field.current?.focus(), [])
  return (
    <textarea
      ref={field}
      aria-label={label}
      value={now}
      maxLength={MAX_NOTE}
      onChange={(e) => setNow(e.target.value)}
      onBlur={() => end(now)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          end(null)
        } else if (isEnter(e) && !composing(e)) {
          // With the main key it goes on to Send, with what is written here.
          if (!withMain(e)) e.preventDefault()
          end(now)
        }
      }}
    />
  )
}

// ---- over the text -------------------------------------------------------------------------------------------------------

/** What stands over the page: drawn in the overlay's dialog or the window itself, since the page's frame is, over everything
 * of the pane. */
function Over({ desk, toText, within, sendAll }: { desk: Desk; toText: () => void; within: HTMLElement; sendAll: () => void }): ReactNode {
  const v = useView(desk)
  if (!v.writing && !v.selected) return null
  const top = within.closest('dialog.ovl, .window')
  if (!top) return null
  if (v.writing) {
    return createPortal(
      <Beside at={v.writing.at} within={within} below className="notebox" label="New note">
        <NewNote
          desk={desk}
          quote={desk.subject.fixed ? v.writing.on.quote : null}
          add={(text, send) => {
            if (!desk.add(text)) return toast(`There are too many notes on this ${desk.subject.kind}: send these first`, { error: true })
            toText()
            if (send) sendAll()
          }}
          cancel={() => {
            desk.cancel()
            toText()
          }}
        />
      </Beside>,
      top,
    )
  }
  if (!v.selected) return null
  const key = keyOf('fileNotes', where())
  return createPortal(
    <Beside at={v.selected.at} within={within} className="selmenu" label="Selected text">
      {/* The page keeps the keys, and its selection with them. */}
      <button type="button" className="al-ghost" onMouseDown={(e) => e.preventDefault()} onClick={() => desk.write()}>
        <Icon name="pen" />
        Add note
        {key ? <kbd aria-hidden="true">{key}</kbd> : null}
      </button>
    </Beside>,
    top,
  )
}

/** Beside a place in the page, inside of the page. `below`: under it, and always in sight; else over it, and out of
 * sight with it. */
function Beside({ at, within, below = false, className, label, children }: { at: PageBox | null; within: HTMLElement; below?: boolean; className: string; label: string; children: ReactNode }): ReactNode {
  const el = useRef<HTMLDivElement>(null)
  const place = () => {
    const me = el.current
    const page = within.querySelector('.fbody')?.getBoundingClientRect()
    const base = me?.offsetParent?.getBoundingClientRect()
    if (!me || !page || !base) return
    const { offsetWidth: w, offsetHeight: h } = me
    const out = at === null || (!below && (at.bottom < 0 || at.top > page.height))
    me.toggleAttribute('data-out', out && !below)
    const { left, top, bottom } = at ?? { left: 8, top: 0, bottom: 0 }
    const x = Math.max(8, Math.min(left, page.width - w - 12))
    const over = top - h - 6
    const under = bottom + (below ? 8 : 6)
    const y = below ? Math.max(8, Math.min(under, page.height - h - 8)) : over >= 4 ? over : Math.max(4, Math.min(under, page.height - h - 4))
    me.style.left = `${page.left - base.left + x}px`
    me.style.top = `${page.top - base.top + y}px`
  }
  const now = useRef(place)
  useLayoutEffect(() => {
    now.current = place
    place()
  })
  useEffect(() => {
    const seen = typeof ResizeObserver === 'function' ? new ResizeObserver(() => now.current()) : null
    if (el.current) seen?.observe(el.current)
    const page = within.querySelector('.fbody')
    if (page) seen?.observe(page)
    return () => seen?.disconnect()
  }, [within])
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a few controls over the text, not a form's fieldset
    <div ref={el} className={className} role="group" aria-label={label}>
      {children}
    </div>
  )
}

/** `quote`: the words the page says it is on, for a subject whose page is not trusted to have marked the same ones. */
function NewNote({ desk, quote, add, cancel }: { desk: Desk; quote: string | null; add: (text: string, send: boolean) => void; cancel: () => void }): ReactNode {
  const [text, setText] = useState(desk.draft)
  const field = useRef<HTMLTextAreaElement>(null)
  const on = useId()
  const empty = !text.trim()
  useEffect(() => {
    // From the page's frame: a window whose frame has the keys gives them to its own field only once it has them.
    if (document.activeElement instanceof HTMLIFrameElement) document.activeElement.blur()
    field.current?.focus({ preventScroll: true })
    // One half written goes on at its end.
    const end = field.current?.value.length ?? 0
    field.current?.setSelectionRange(end, end)
  }, [])
  return (
    <>
      {quote === null ? null : (
        // Its gaps are one space each: a page could push its words out of sight with them.
        <div className="q" id={on} dir="auto">
          {quote.replace(/\s+/g, ' ').trim()}
        </div>
      )}
      <textarea
        ref={field}
        aria-label="Your note"
        aria-describedby={quote === null ? undefined : on}
        placeholder={desk.subject.hints.note}
        value={text}
        maxLength={MAX_NOTE}
        onChange={(e) => {
          desk.keepDraft(e.target.value)
          setText(e.target.value)
        }}
        onBlur={() => {
          // A click in the page, with nothing written: the person went on without a note.
          if (empty) setTimeout(() => document.activeElement instanceof HTMLIFrameElement && !desk.draft.trim() && desk.cancel())
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            return cancel()
          }
          if (!isEnter(e)) return
          e.stopPropagation()
          if (composing(e)) return
          e.preventDefault()
          if (!empty) add(text, withMain(e))
        }}
      />
      <div className="row">
        <span className="hint">Enter adds it, {sendKey()} also sends</span>
        <button type="button" className="al-ghost al-small" onClick={cancel}>
          Cancel
        </button>
        <button type="button" className="al-primary al-small" disabled={empty} onClick={() => add(text, false)}>
          Add note
        </button>
      </div>
    </>
  )
}
