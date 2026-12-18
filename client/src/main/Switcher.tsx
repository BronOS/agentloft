// The tab switcher (Ctrl+Tab, and Ctrl+Shift+] or [ in a browser): every tab, members of groups and splits too, most
// recent first. Holding Ctrl, Tab (or ] and [, or the arrows) moves on; letting go of Ctrl, Enter or a click picks. A
// group then shows the one picked, a split focuses its pane. Esc closes it and nothing changes.

import { panes } from '@agentloft/sdk/layout.ts'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useHere, useWin, type Win } from '../context.ts'
import { ActionGroups } from '../plugins/ActionButtons.tsx'
import { KindMark, Status } from '../ui/kit.tsx'
import { itemName, label, tabStatus } from './tabs.ts'

/** Opened by the next-tab key: start on the tab before this one. By the previous-tab key: on the oldest. */
let backwards = false

/** Opens the switcher, on the next most recent tab (`back`: on the least recent). */
export function openSwitcher(w: Pick<Win, 'ask'>, back = false): void {
  backwards = back
  w.ask({ kind: 'switcher' })
}

export function Switcher({ open, onClose }: { open: boolean; onClose: () => void }): ReactNode {
  const { layout, tabs, views, view, project } = useWin()
  const { pick } = useHere()
  const ref = useRef<HTMLDialogElement>(null)
  const listId = useId()
  /** The terminals of the tab row in the order they were last on show here, the latest first. */
  const [recent, setRecent] = useState<number[]>([])
  useEffect(() => {
    const seen = () => {
      const t = view.focused
      if (t !== null) setRecent((r) => (r[0] === t ? r : [t, ...r.filter((x) => x !== t)]))
    }
    seen()
    return view.onChange(seen)
  }, [view])

  const all = layout.main.flatMap((top) => panes(top).map((t) => ({ t, top })))
  const rank = (t: number) => {
    const r = recent.indexOf(t)
    return r < 0 ? 1000 + all.findIndex((x) => x.t === t) : r
  }
  const hits = all.filter((h) => tabs.has(h.t)).toSorted((a, b) => rank(a.t) - rank(b.t))
  const [at, setAt] = useState(0)
  const index = Math.max(0, Math.min(at, hits.length - 1))
  const count = useRef(0)
  useEffect(() => {
    count.current = hits.length
  })

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      setAt(backwards ? count.current - 1 : Math.min(1, count.current - 1))
      d.showModal()
      d.querySelector<HTMLElement>('[role="listbox"]')?.focus()
    }
    if (!open && d.open) d.close()
  }, [open])

  const choose = (i: number) => {
    const h = hits[i]
    ref.current?.close()
    if (h && project) pick(project.id, h.t)
  }
  const step = (by: number) => hits.length && setAt((index + by + hits.length) % hits.length)

  return (
    <dialog
      ref={ref}
      className="sw"
      aria-label="Switch tab"
      onClose={onClose}
      onKeyDown={(e) => {
        const by =
          e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : e.key === 'ArrowDown' || e.code === 'BracketRight' ? 1 : e.key === 'ArrowUp' || e.code === 'BracketLeft' ? -1 : 0
        if (by) {
          e.preventDefault()
          e.stopPropagation()
          step(by)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          choose(index)
        }
      }}
      onKeyUp={(e) => {
        if (e.key === 'Control' && ref.current?.open) choose(index)
      }}
    >
      {open ? (
        <>
          <div className="swt">Every tab, members of groups and splits too. Let go of Ctrl to pick.</div>
          {/* A list the keys move through, as the finder's: a <select> cannot show these rows. */}
          <ul
            className="swl"
            id={listId}
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role
            role="listbox"
            tabIndex={-1}
            aria-label="Tabs, most recent first"
            aria-activedescendant={hits[index] ? `${listId}-${index}` : undefined}
          >
            {hits.map((h, i) => {
              const tab = tabs.get(h.t)!
              const st = tabStatus(tab)
              return (
                <li key={h.t} role="presentation">
                  <button
                    type="button"
                    id={`${listId}-${i}`}
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an <option> lives only in a <select>
                    role="option"
                    aria-selected={i === index}
                    tabIndex={-1}
                    onClick={() => choose(i)}
                  >
                    {st ? <Status st={st.st} label={st.label} /> : <KindMark kind={tab.kind} />}
                    <span className="nm">{label(tab)}</span>
                    <span className="g">
                      {h.top.kind === 'group' ? `❐ in group “${itemName(h.top, tabs, views)}”` : h.top.kind === 'split' ? `◫ in split “${itemName(h.top, tabs, views)}”` : ''}
                    </span>
                  </button>
                  {/* The selected row's plugin buttons ("From <plugin>"), beside it: a button never sits in another. */}
                  {i === index ? <ActionGroups place="tabSwitch" target={{ terminal: h.t }} onPress={() => ref.current?.close()} /> : null}
                </li>
              )
            })}
          </ul>
        </>
      ) : null}
    </dialog>
  )
}
