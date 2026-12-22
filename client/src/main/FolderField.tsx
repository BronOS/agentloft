// A folder path field that completes folders as the person types: the combobox pattern (the input keeps focus, the
// folders are its listbox, the active one named by aria-activedescendant). The daemon lists the folders under what is
// typed; asked again a moment after the typing stops, and an answer to older typing is dropped.
//
// Keys: ↓/↑ move through the folders (↑ from the first goes back to what was typed), Enter takes the active one
// (with none active it submits the form, as a field does), with the list open Tab takes the active one, else completes as far as the
// folders agree (one folder: all of it), else moves on as Tab does; Esc closes the list (a second Esc closes the
// dialog). A folder taken fills the field with a "/" after it, so its own folders come next.

import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react'

/** The daemon's answer: each folder as the field's next value, sorted; `more` when it cut the list. */
export interface FolderList {
  folders: string[]
  more: boolean
}

/** How long typing must pause before the daemon is asked. */
export const ASK_AFTER_MS = 150

/** The longest start all the folders share, as the first one spells it (case aside: the daemon matches the typed part
 * without it). */
export function sharedStart(folders: readonly string[]): string {
  if (!folders.length) return ''
  let n = folders[0]!.length
  for (const f of folders) {
    let i = 0
    while (i < n && i < f.length && f[i]!.toLowerCase() === folders[0]![i]!.toLowerCase()) i++
    n = i
  }
  return folders[0]!.slice(0, n)
}

/** A folder's own name, what its row shows. */
const nameOf = (folder: string): string => folder.slice(folder.lastIndexOf('/') + 1) || folder

export function FolderField({
  id,
  value,
  onChange,
  list,
  ...input
}: {
  id: string
  value: string
  onChange: (v: string) => void
  /** The folders under a typed path; null where nothing can list them (the field is a plain one then). */
  list: ((path: string) => Promise<FolderList>) | null
} & Pick<InputHTMLAttributes<HTMLInputElement>, 'aria-invalid' | 'aria-describedby'>): ReactNode {
  const [focused, setFocused] = useState(false)
  const [found, setFound] = useState<FolderList>({ folders: [], more: false })
  /** The folders answer this typing: shown only while it is still what the field holds. */
  const [foundFor, setFoundFor] = useState<string | null>(null)
  /** The active folder, by its path: an answer that still lists it keeps it active. */
  const [active, setActive] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)
  const asked = useRef(0)
  const listId = useId()
  const field = useRef<HTMLInputElement>(null)
  /** A pointer is down in this window: a press elsewhere takes the focus before its click. */
  const pressing = useRef(false)
  useEffect(() => {
    const down = () => void (pressing.current = true)
    const up = () => void (pressing.current = false)
    addEventListener('pointerdown', down, true)
    addEventListener('pointerup', up, true)
    addEventListener('pointercancel', up, true)
    // A press whose end this window never sees (a menu of the system's opened on it).
    addEventListener('blur', up)
    return () => {
      removeEventListener('pointerdown', down, true)
      removeEventListener('pointerup', up, true)
      removeEventListener('pointercancel', up, true)
      removeEventListener('blur', up)
    }
  }, [])
  // Leaving the field closes the list; during a press, once the press is over (after its click): the list closing at
  // once would shrink the dialog under the pointer, and the press would come up beside what it went down on.
  const leave = () => {
    if (!pressing.current) return setFocused(false)
    const over = () => {
      removeEventListener('pointerup', over, true)
      removeEventListener('pointercancel', over, true)
      setTimeout(() => {
        if (document.activeElement !== field.current) setFocused(false)
      }, 0)
    }
    addEventListener('pointerup', over, true)
    addEventListener('pointercancel', over, true)
  }

  // A moment after the typing stops, the daemon lists the folders under it; an answer to older typing is dropped.
  useEffect(() => {
    if (!list || !focused) return
    const n = ++asked.current
    const timer = setTimeout(() => {
      list(value).then(
        (r) => {
          if (n !== asked.current) return
          setFound({ folders: Array.isArray(r.folders) ? r.folders : [], more: r.more === true })
          setFoundFor(value)
        },
        () => {
          if (n === asked.current) setFound({ folders: [], more: false })
        },
      )
    }, ASK_AFTER_MS)
    return () => clearTimeout(timer)
  }, [list, value, focused])

  // Typed further within the same folder: the last answer, narrowed, until the daemon's next one.
  const narrowed =
    foundFor !== null && value.toLowerCase().startsWith(foundFor.toLowerCase()) && !value.slice(foundFor.length).includes('/')
  const folders = foundFor === value ? found.folders : narrowed ? found.folders.filter((f) => f.toLowerCase().startsWith(value.toLowerCase())) : []
  const open = focused && !closed && folders.length > 0
  const at = open && active !== null ? folders.indexOf(active) : -1

  const type = (v: string) => {
    setClosed(false)
    setActive(null)
    onChange(v)
  }
  const take = (folder: string) => type(`${folder}/`)

  return (
    <div className="folderfield">
      <input
        ref={field}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={at >= 0 ? `${listId}-${at}` : undefined}
        value={value}
        onChange={(e) => type(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={leave}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        {...input}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && folders.length) {
            e.preventDefault()
            setClosed(false)
            setActive(folders[open ? Math.min(at + 1, folders.length - 1) : 0]!)
          } else if (e.key === 'ArrowUp' && open) {
            e.preventDefault()
            setActive(at > 0 ? folders[at - 1]! : null)
          } else if (e.key === 'Enter' && at >= 0) {
            e.preventDefault()
            take(folders[at]!)
          } else if (e.key === 'Tab' && !e.shiftKey && open) {
            // Only the list in sight: with it closed, Tab moves on.
            const one = at >= 0 ? folders[at]! : folders.length === 1 ? folders[0]! : null
            const further = one === null ? sharedStart(folders) : null
            if (one !== null) {
              e.preventDefault()
              take(one)
            } else if (further && further.length > value.length) {
              e.preventDefault()
              type(further)
            }
          } else if (e.key === 'Escape' && open) {
            // The list closes; the dialog stays for a second Esc.
            e.preventDefault()
            e.stopPropagation()
            setClosed(true)
          }
        }}
      />
      {open ? (
        <div className="folderlist">
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role -- the combobox's popup: a <select> cannot be one */}
          <ul id={listId} role="listbox" aria-label="Folders">
            {folders.map((f, i) => (
              // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the keys are the input's (aria-activedescendant)
              <li
                key={f}
                id={`${listId}-${i}`}
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role -- an <option> lives only in a <select>; the keys are the input's
                role="option"
                aria-selected={i === at}
                title={f}
                // The input keeps the focus: a press here must not blur it before the click.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => take(f)}
                ref={i === at ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
              >
                {nameOf(f)}
              </li>
            ))}
          </ul>
          {found.more ? <p className="more">More folders: type more of the name.</p> : null}
        </div>
      ) : null}
    </div>
  )
}
