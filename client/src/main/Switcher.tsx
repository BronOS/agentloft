// The tab switcher (Ctrl+Tab, and Ctrl+Shift+] or [ in a browser): every tab, members of groups and splits too, pages,
// rooms and plugin views as well as terminals, most recent first: one press and release goes back to the tab before. Holding Ctrl, Tab (or ] and [, or the arrows) moves on; letting go of Ctrl, Enter or a click picks. A
// group then shows the one picked, a split focuses its pane. Esc closes it and nothing changes.

import { appWindow } from '@agentloft/sdk/bridge.ts'
import { keyOf, leafKey } from '@agentloft/sdk/layout.ts'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useHere, useWin, type Win } from '../context.ts'
import { ActionGroups } from '../plugins/ActionButtons.tsx'
import { LeafMark } from './TabMenu.tsx'
import { focusedPane, itemName, leafItem, leaves } from './tabs.ts'
import { TabMarks } from './TabMarks.tsx'

/** Opened by the next-tab key: start on the tab before this one. By the previous-tab key: on the oldest. */
let backwards = false
/** Ctrl was let go since the key: a quick press may be over before the list is drawn. */
let released = false

/** Opens the switcher, on the next most recent tab (`back`: on the least recent). */
export function openSwitcher(w: Pick<Win, 'ask'>, back = false): void {
  backwards = back
  released = false
  w.ask({ kind: 'switcher' })
}

export function Switcher({ open, onClose }: { open: boolean; onClose: () => void }): ReactNode {
  const { layout, tabs, views, pages, rooms, files, view, project } = useWin()
  const { pick } = useHere()
  const ref = useRef<HTMLDialogElement>(null)
  const listId = useId()
  /** The panes of the tab row, by key, in the order they were last on show here, the latest first. */
  const [recent, setRecent] = useState<readonly string[]>([])
  useEffect(() => {
    const seen = () => {
      // What the selected tab is on: a terminal with the keys in a panel is not a tab of the row.
      const top = layout.main.find((t) => keyOf(t) === view.selected)
      if (!top) return
      const key = leafKey(focusedPane(top, view))
      setRecent((r) => (r[0] === key ? r : [key, ...r.filter((x) => x !== key)]))
    }
    seen()
    return view.onChange(seen)
  }, [view, layout])

  const all = layout.main.flatMap((top) => leaves(top).map((leaf) => ({ leaf, key: leafKey(leaf), top })))
  const rank = (key: string) => {
    const r = recent.indexOf(key)
    return r < 0 ? recent.length + all.findIndex((x) => x.key === key) : r
  }
  const hits = all.filter((h) => typeof h.leaf !== 'number' || tabs.has(h.leaf)).toSorted((a, b) => rank(a.key) - rank(b.key))
  const [at, setAt] = useState(0)
  const index = Math.max(0, Math.min(at, hits.length - 1))
  const count = useRef(0)
  useEffect(() => {
    count.current = hits.length
  })

  /** Closes started here whose `close` event is still to come. It comes late: by then the next press may have opened the
   * list again, which it must not close. */
  const closing = useRef(0)
  const shut = () => {
    if (!ref.current?.open) return
    closing.current++
    ref.current.close()
  }
  const choose = (i: number) => {
    const h = hits[i]
    shut()
    onClose()
    if (h && project) pick(project.id, h.leaf)
  }
  const chooseNow = useRef<(i?: number) => void>(() => {})
  useEffect(() => {
    chooseNow.current = (i = index) => choose(i)
  })

  useEffect(() => {
    const up = () => {
      released = true
      if (ref.current?.open) chooseNow.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Control') up()
    }
    addEventListener('keyup', onKey, { capture: true })
    // In the app Ctrl may be let go inside a page, which keeps its keys until the list has them.
    const off = appWindow?.onSwitchUp?.(up)
    return () => {
      removeEventListener('keyup', onKey, { capture: true })
      off?.()
    }
  }, [])
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      const first = backwards ? count.current - 1 : Math.min(1, count.current - 1)
      setAt(first)
      d.showModal()
      d.querySelector<HTMLElement>('[role="listbox"]')?.focus()
      if (released) chooseNow.current(first)
    }
    if (!open && d.open) {
      closing.current++
      d.close()
    }
  }, [open])

  const step = (by: number) => hits.length && setAt((index + by + hits.length) % hits.length)

  return (
    <dialog
      ref={ref}
      className="sw"
      aria-label="Switch tab"
      onClose={() => {
        if (closing.current) closing.current--
        else onClose()
      }}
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
              const tab = typeof h.leaf === 'number' ? tabs.get(h.leaf) : undefined
              return (
                <li key={h.key} role="presentation">
                  <button
                    type="button"
                    id={`${listId}-${i}`}
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an <option> lives only in a <select>
                    role="option"
                    aria-selected={i === index}
                    tabIndex={-1}
                    onClick={() => choose(i)}
                  >
                    {tab ? <TabMarks tab={tab} /> : typeof h.leaf === 'number' ? null : <LeafMark leaf={h.leaf} />}
                    <span className="nm">{itemName(leafItem(h.leaf), tabs, views, pages, rooms, files)}</span>
                    <span className="g">
                      {h.top.kind === 'group' ? `❐ in group “${itemName(h.top, tabs, views, pages, rooms, files)}”` : h.top.kind === 'split' ? `◫ in split “${itemName(h.top, tabs, views, pages, rooms, files)}”` : ''}
                    </span>
                  </button>
                  {/* The selected row's plugin buttons ("From <plugin>"), beside it: a button never sits in another. */}
                  {i === index && tab ? <ActionGroups place="tabSwitch" target={{ terminal: tab.terminal }} onPress={() => ref.current?.close()} /> : null}
                </li>
              )
            })}
          </ul>
        </>
      ) : null}
    </dialog>
  )
}
