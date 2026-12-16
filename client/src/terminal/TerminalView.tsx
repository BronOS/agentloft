// The shown tab's terminal: one xterm.js view, the notices above it, and the attachment to the daemon.

import type { Settings, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { terminalTheme, palette, type Look } from '../look.ts'
import type { Session } from '../session/session.ts'
import { Notice, type NoticeAction, type Tone } from '../ui/kit.tsx'
import { VisibleTerminal, type Target } from './visible.ts'
import { createXterm, type Xterm, type XtermLook } from './xterm.ts'
import { commandLine } from '../main/argv.ts'

/** The last viewport measured from a laid-out pane, for a new terminal's first size (`terminal.open` needs one before
 * any view). */
export const viewportHint = { cols: 100, rows: 30 }

// Keys go to the terminal a person picks or opens (a click in the tab list, the finder, New tab, Run again), so
// typing goes straight there. The request waits until that terminal is the one shown.
let wantsFocus: number | null = null
/** Keys held for a terminal while it is being attached, at most (UTF-16 units): a paste fits; they go in pieces. */
const HELD_MAX = 1_048_576
const focusListeners = new Set<() => void>()

/** Puts keyboard focus in `terminal` as soon as it is shown (at once if it already is). */
export function focusTerminal(terminal: number): void {
  wantsFocus = terminal
  for (const l of focusListeners) l()
}

/** Terminals this page opened and has not shown yet: opening a tab is the gesture that sizes it, so its first attach
 * here takes the size (as `terminal.fit`), once the pane has a real size to give. */
const sameRun = (a: Target | null, b: Target | null) => a !== null && b !== null && a.terminal === b.terminal && a.run === b.run

/** The daemon's limit on one `terminal.input`, in UTF-8 bytes. */
export const INPUT_MAX = 65_536

/** Splits input into pieces of at most `max` UTF-8 bytes, never inside a character. */
export function inputPieces(data: string, max = INPUT_MAX): string[] {
  if (data.length * 3 <= max) return [data]
  const pieces: string[] = []
  let piece = ''
  let bytes = 0
  for (const ch of data) {
    const cp = ch.codePointAt(0)!
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + n > max) {
      pieces.push(piece)
      piece = ''
      bytes = 0
    }
    piece += ch
    bytes += n
  }
  if (piece) pieces.push(piece)
  return pieces
}

const utf8 = new TextEncoder()
/** How long a piece the program's full queue refuses is tried again before the rest is given up, and how often. */
export const PATIENCE_MS = 3_000
const RETRY_MS = 100
/** The daemon's refusal of input that would overfill the program's queue. */
const full = (e: unknown) => e instanceof Error && e.message.includes('not reading its input')

/** One key's worth of input: a character (of any length in UTF-8), or the escape sequence a key sends (an arrow, a
 * function key, Alt with a key). A paste is more: it arrives as one piece of input, not one call per key. */
export function oneKey(data: string): boolean {
  let n = 0
  for (const _ of data) if (++n > 1) break
  if (n === 1) return true
  return data.startsWith('\x1b') && data.length <= 8 && !data.includes('\x1b', 1)
}

/** What the person is told when input stops at a refused piece. */
export function cutShort(e: unknown, paste: boolean): string {
  const reason = e instanceof Error ? e.message.replace(/^\w+: /, '') : String(e)
  return `${paste ? 'Paste' : 'Typing'} cut short: ${reason}`
}

export const openedHere = new Set<number>()

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

export type Size = { cols: number; rows: number; owner: number | null }

/** A tab with something to show is attached: a running program, or an exited one's last screen. */
export function attachable(tab: TabInfo): boolean {
  return tab.state.kind === 'running' || tab.state.kind === 'exited'
}

export interface NoticeProps {
  tone: Tone
  title: string
  text: string
  actions: NoticeAction[]
}

export interface NoticeInput {
  tab: TabInfo
  owner: boolean
  size: Size | null
  connection: number | null
  typed: boolean
  trouble: string | null
  /** Input that stopped short (a paste the program would not read), and why; it stays until the person types again. */
  cut: string | null
  dismissCut: () => void
  folder: string | null
  hostName: string
  run: () => void
  close: () => void
  fit: () => void
}

/** The one notice the strip shows, most pressing first. */
export function noticeFor(n: NoticeInput): NoticeProps | null {
  const { tab, owner } = n
  const program = tab.argv ? commandLine(tab.argv) : 'the shell'
  const runAgain: NoticeAction[] = owner
    ? [
        { label: 'Run again', primary: true, onClick: n.run },
        { label: 'Close tab', ghost: true, onClick: n.close },
      ]
    : []
  if (n.trouble) return { tone: 'warn', title: 'This terminal cannot be shown right now', text: n.trouble, actions: [] }
  if (n.cut)
    return {
      tone: 'warn',
      title: n.cut,
      text: 'What came after that point was not sent.',
      actions: [{ label: 'OK', ghost: true, onClick: n.dismissCut }],
    }
  switch (tab.state.kind) {
    case 'stopped':
      return {
        tone: 'off',
        title: `${tab.title} stopped when agentloft restarted`,
        text: owner ? `Run again starts ${program} in this tab.` : 'The host can run it again.',
        actions: runAgain,
      }
    case 'folderMissing':
      return {
        tone: 'warn',
        title: 'The project folder is missing',
        text: `${n.folder ?? 'The folder'} is not there any more. ${owner ? 'Run again once it is back, or close the tab.' : ''}`.trim(),
        actions: runAgain,
      }
    case 'exited': {
      const code = tab.state.code
      return {
        tone: code === 0 || code === null ? 'off' : 'error',
        title: `${tab.title} exited${code === null ? '' : ` (code ${code})`}`,
        text: 'The program finished. The tab stays so you can read the output.',
        actions: runAgain,
      }
    }
    case 'running':
      break
  }
  if (!owner && n.typed)
    return { tone: 'info', title: 'Read only', text: `${n.hostName} lets you watch, not type.`, actions: [] }
  if (owner && n.size && n.size.owner !== null && n.connection !== null && n.size.owner !== n.connection)
    return {
      tone: 'info',
      title: 'Sized for another screen',
      text: `This terminal is ${n.size.cols}×${n.size.rows}, set by another window. Fit it to this one?`,
      actions: [{ label: 'Fit to this screen', primary: true, onClick: n.fit }],
    }
  return null
}

function xtermLook(look: Look, font = 'Menlo', size = 13, cursorBlink = false): XtermLook {
  return { theme: terminalTheme(palette(look)), font, size, cursorBlink }
}

export function TerminalView({
  session,
  tab,
  owner,
  look,
  settings,
  folder,
  hostName = 'The host',
  onClose,
}: {
  session: Session
  tab: TabInfo | null
  owner: boolean
  look: Look
  settings: Settings | null
  folder: string | null
  hostName?: string
  /** Closes a tab the way the tab list does; without it, the notice's Close tab closes it directly. */
  onClose?: (tab: TabInfo) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const ctl = useRef<{
    xterm: Xterm
    visible: VisibleTerminal
    measured: () => { cols: number; rows: number } | undefined
    show: (target: Target | null) => void
  } | null>(null)
  const [size, setSize] = useState<Size | null>(null)
  const [trouble, setTrouble] = useState<string | null>(null)
  const [cut, setCut] = useState<{ terminal: number; text: string } | null>(null)
  /** The terminal a guest tried to type into; the notice shows while that terminal is shown. */
  const [typedOn, setTypedOn] = useState<number | null>(null)
  const [connection, setConnection] = useState<number | null>(session.client?.connection ?? null)
  const termFont = settings?.termFont
  const termSize = settings?.termSize
  const cursorBlink = settings?.cursorBlink
  const wanted = useMemo(
    () => xtermLook(look, termFont, termSize, cursorBlink),
    [look, termFont, termSize, cursorBlink],
  )
  const lookRef = useRef(wanted)

  useEffect(() => {
    if (!host.current || !area.current) return
    const xterm = createXterm(host.current, area.current, lookRef.current)
    const pane = area.current
    // Only a pane that is laid out is measured: one with no size yet (just mounted, or hidden) would propose the
    // smallest terminal there is, and that would be sent as the size.
    const measured = () => {
      if (pane.clientWidth < 1 || pane.clientHeight < 1) return undefined
      const m = xterm.measure()
      if (m) Object.assign(viewportHint, m)
      return m
    }
    /** The run of a terminal this connection has attached; input before that is refused, so it is held until then.
     * A new run (Run again) is a new attach: the daemon let the old run's viewers go. */
    let attached: Target | null = null
    let held: { target: Target; data: string[]; length: number; full: boolean } | null = null
    /** A connection to the daemon is up. Keys typed while it is not are dropped, never held: the terminal they were
     * typed at may be gone when it comes back (a stopped daemon restores a shell as a new one, run 1 again). */
    let live = session.client !== null
    /** Input waiting to go, in pieces of at most 64 KiB (the daemon's limit). One piece is in flight at a time. A piece
     * refused because the program's queue is full is tried again while the program is reading, only slower than the
     * page sends; refused for {@link PATIENCE_MS} in a row, it stops everything after it: the program gets the
     * start of a long paste, never a start and an end with a gap. Keys typed meanwhile join the last piece, so
     * typing during a round trip costs no extra requests. */
    const queue: { terminal: number; data: string; bytes: number; paste: boolean; refused?: number }[] = []
    let sending = false
    let gone = false
    /** Counts connections: an answer or a retry from an earlier one never touches the queue of a later one. */
    let generation = 0
    const pump = () => {
      const next = sending ? undefined : queue.shift()
      if (!next) return
      sending = true
      const mine = generation
      const current = () => !gone && mine === generation
      session.call('terminal.input', { terminal: next.terminal, data: next.data }).then(
        () => {
          if (!current()) return
          sending = false
          pump()
        },
        (e: unknown) => {
          if (!current()) return
          if (full(e) && Date.now() - (next.refused ??= Date.now()) < PATIENCE_MS) {
            setTimeout(() => {
              if (!current()) return
              sending = false
              queue.unshift(next)
              pump()
            }, RETRY_MS)
            return
          }
          sending = false
          // Nothing after a refused piece goes to that terminal: the program never gets input with a gap in it.
          let paste = next.paste
          for (let i = queue.length - 1; i >= 0; i--)
            if (queue[i]!.terminal === next.terminal) {
              paste ||= queue[i]!.paste
              queue.splice(i, 1)
            }
          // Only a program that will not read is worth a word; other refusals (the program has ended) the tab's own
          // notice already explains. It says paste only when a paste was cut, not keys typed one at a time.
          if (full(e)) setCut({ terminal: next.terminal, text: cutShort(e, paste) })
          else console.warn('terminal.input', e)
          pump()
        },
      )
    }
    /** `paste`: more than one key's worth arrived at once (by default, judged from `data` itself). */
    const send = (terminal: number, data: string, paste = !oneKey(data)) => {
      for (const piece of inputPieces(data)) {
        const bytes = utf8.encode(piece).length
        const last = queue.at(-1)
        if (last && last.terminal === terminal && last.bytes + bytes <= INPUT_MAX) {
          last.data += piece
          last.bytes += bytes
          last.paste ||= paste
        } else queue.push({ terminal, data: piece, bytes, paste })
      }
      pump()
    }
    const takeSize = () => {
      const terminal = attached?.terminal ?? null
      if (terminal === null || !openedHere.has(terminal) || !measured()) return
      openedHere.delete(terminal)
      session.call('terminal.fit', { terminal }).catch(() => {})
    }
    const visible = new VisibleTerminal({
      sink: {
        snapshot: (cols, rows, bytes) => xterm.snapshot(cols, rows, bytes),
        output: (bytes) => xterm.output(bytes),
        size: (cols, rows, o) => {
          xterm.resize(cols, rows)
          setSize({ cols, rows, owner: o })
        },
        exit: () => {},
        trouble: setTrouble,
        clear: () => {
          xterm.clear()
          setSize(null)
          setTrouble(null)
        },
      },
      viewport: () => measured() ?? { ...viewportHint },
      onError: (terminal, e) => {
        // Keys typed at a tab whose attach failed never run there later.
        if (held?.target.terminal === terminal) held = null
        setTrouble(e instanceof Error ? e.message : String(e))
      },
      onAttached: (target) => {
        attached = target
        if (owner) takeSize()
        // Keys typed while this run was being attached, in order. Keys held for another tab (typed after a switch
        // away from this one) stay held for it.
        if (held && sameRun(held.target, target)) {
          if (held.data.length) send(target.terminal, held.data.join(''), !held.data.every(oneKey))
          held = null
        }
      },
    })
    const show = (target: Target | null) => {
      // Keys held for a tab that never attached are dropped when the person leaves it: they never run there later.
      if (held && !sameRun(held.target, target)) held = null
      visible.show(target)
    }
    ctl.current = { xterm, visible, measured, show }
    const offs: (() => void)[] = []
    if (owner) {
      xterm.onInput((data) => {
        // The tab on screen, not the stream: during a switch's wait the old stream is still attached, and keys typed
        // then belong to the new tab. Until the new tab is attached, they wait (up to 1 Mi characters); leaving the tab
        // first, or its attach failing, drops them.
        const target = visible.target
        if (!target || !live) return
        if (sameRun(attached, target) && visible.stream?.terminal === target.terminal) {
          setCut(null)
          return send(target.terminal, data)
        }
        if (!held || !sameRun(held.target, target)) held = { target, data: [], length: 0, full: false }
        // Dropped like the paste before it; the word about it stays.
        if (held.full) return
        setCut(null)
        if (held.length + data.length > HELD_MAX) {
          // What was held is sent; this and whatever is typed after it is not, so an Enter never runs without the
          // paste before it.
          held.full = true
          setCut({ terminal: target.terminal, text: 'Paste cut short: too much was typed before the tab was ready' })
          return
        }
        held.data.push(data)
        held.length += data.length
      })
    } else {
      // A guest's keys never reach the program; the first one says why. Keys typed at the page itself count too: a
      // click below the terminal's last row leaves focus on the page.
      const said = (e: Event) => {
        const at = e.target instanceof Node ? e.target : null
        if (at !== document.body && !pane.contains(at)) return
        if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey || MODIFIERS.has(e.key))) return
        setTypedOn(visible.target?.terminal ?? null)
      }
      document.addEventListener('keydown', said, true)
      document.addEventListener('paste', said, true)
      offs.push(() => {
        document.removeEventListener('keydown', said, true)
        document.removeEventListener('paste', said, true)
      })
    }
    // A click anywhere in the pane, below the last row too, focuses the terminal.
    const focus = (e: MouseEvent) => {
      if (e.button === 0) setTimeout(() => xterm.focus(), 0)
    }
    pane.addEventListener('mousedown', focus)
    offs.push(() => pane.removeEventListener('mousedown', focus))
    offs.push(
      session.onClient((c) => {
        // A new connection has attached nothing yet; a lost one drops what was held for it.
        attached = null
        live = c !== null
        // What was waiting for the old connection is not sent on the next one.
        generation++
        sending = false
        queue.length = 0
        if (!c) held = null
        setConnection(c?.connection ?? null)
        visible.setClient(c)
      }),
    )
    visible.setClient(session.client)
    let timer: ReturnType<typeof setTimeout> | undefined
    const ro = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const m = measured()
        if (!m) return
        visible.viewport(m.cols, m.rows)
        if (owner) takeSize()
      }, 100)
    })
    ro.observe(pane)
    return () => {
      gone = true
      clearTimeout(timer)
      ro.disconnect()
      for (const off of offs) off()
      visible.dispose()
      xterm.dispose()
      ctl.current = null
    }
  }, [session, owner])

  const terminal = tab && attachable(tab) ? tab.terminal : null
  const run = tab?.run ?? 0
  useEffect(() => {
    ctl.current?.show(terminal === null ? null : { terminal, run })
  }, [terminal, run])

  useEffect(() => {
    const check = () => {
      const c = ctl.current
      if (!c || terminal === null || wantsFocus !== terminal) return
      wantsFocus = null
      // After the click's own focus changes settle: a closing dialog or menu gives focus back to its opener. A field
      // that took focus meanwhile keeps it (a double click on a tab renames it: its first click asked for the keys).
      requestAnimationFrame(() => {
        const field = document.activeElement?.matches('input, select, textarea:not(.xterm-helper-textarea), [contenteditable]')
        if (ctl.current === c && !field) c.xterm.focus()
      })
    }
    check()
    focusListeners.add(check)
    return () => void focusListeners.delete(check)
  }, [terminal])

  useEffect(() => {
    lookRef.current = wanted
    const c = ctl.current
    if (!c) return
    // A new font or size changes how many cells fit: the terminal is offered the new count, as on a resize.
    void c.xterm.setLook(wanted).then(() => {
      if (ctl.current !== c) return
      const m = c.measured()
      if (m) c.visible.viewport(m.cols, m.rows)
    })
  }, [wanted])

  const notice = tab
    ? noticeFor({
        tab,
        owner,
        size,
        connection,
        typed: typedOn !== null && typedOn === terminal,
        trouble,
        cut: cut !== null && cut.terminal === terminal ? cut.text : null,
        dismissCut: () => {
          setCut(null)
          focusTerminal(tab.terminal)
        },
        folder,
        hostName,
        run: () => {
          focusTerminal(tab.terminal)
          session.call('terminal.restart', { terminal: tab.terminal }).catch((e: unknown) => setTrouble(String(e)))
        },
        close: () =>
          onClose ? onClose(tab) : void session.call('terminal.close', { terminal: tab.terminal }).catch((e: unknown) => setTrouble(String(e))),
        fit: () => void session.call('terminal.fit', { terminal: tab.terminal }).catch((e: unknown) => setTrouble(String(e))),
      })
    : null

  return (
    <div className="cb">
      {notice ? (
        <div className="strip">
          <Notice tone={notice.tone} title={notice.title} actions={notice.actions}>
            {notice.text}
          </Notice>
        </div>
      ) : null}
      <div className="panes">
        <div className="pane" ref={area} data-terminal={terminal ?? undefined}>
          <div className="term-host" ref={host} />
        </div>
      </div>
    </div>
  )
}
