// One pane's terminal: an xterm.js view while the pane is on screen, the notices above it, and the attachment to the
// daemon. A pane that is hidden lets its xterm.js view and its WebGL context go, and redraws from a snapshot when it
// is shown again.

import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { terminalTheme, palette, type Look } from '../look.ts'
import { useOwn } from '../own.ts'
import type { Session } from '../session/session.ts'
import { Notice, type NoticeAction, type Tone } from '../ui/kit.tsx'
import { focus } from './focus.ts'
import { byMouse, createInput, KeyOwner, oneKey, type Input } from './input.ts'
import { notLoaded } from '../files/system.ts'
import { toast } from '../ui/toast.tsx'
import { takesFiles, type Dropped } from './takesFiles.ts'
import { sameRun, VisibleTerminal, type Target } from './visible.ts'
import { createXterm, type Xterm, type XtermLook } from './xterm.ts'
import { zoom } from './zoom.ts'
import { ranLine } from '../main/argv.ts'
import { noteOffersFresh } from '../agents/AgentNotes.tsx'

export { cutShort, INPUT_MAX, inputPieces, oneKey, PATIENCE_MS } from './input.ts'

/** The last viewport measured by the pane with the keys, for a new terminal's first size (`terminal.open` needs one
 * before any view). */
export const viewportHint = { cols: 100, rows: 30 }

/** Gives `terminal` the keys: a person's act here (a click in the tab list, the finder, New tab, Run again). The pane
 * that shows it takes the browser's focus as soon as it does. */
export const focusTerminal = (terminal: number): void => focus.take(terminal)

/** What gives each shown terminal's view the browser's focus, if it may have it. */
const givers = new Map<number, () => void>()
/** The browser's focus to the terminal with the keys now, not a frame later: for a dialog that just closed, whose opener
 * may be gone. What is typed in that frame would reach nothing. */
export const focusNow = (): void => {
  if (focus.terminal !== null) givers.get(focus.terminal)?.()
}

/** Keys held for a terminal while it is being attached, at most (UTF-16 units): a paste fits; they go in pieces. */
const HELD_MAX = 1_048_576

/** One input queue per terminal, shared by every pane of the session; a new connection starts them afresh. */
const inputs = new WeakMap<Session, Input>()
function inputFor(session: Session): Input {
  let input = inputs.get(session)
  if (!input) {
    const made = createInput({
      call: (terminal, data) => session.call('terminal.input', { terminal, data }),
      later: (fn, ms) => void setTimeout(fn, ms),
      now: () => Date.now(),
    })
    session.onClient(() => made.reset())
    inputs.set(session, (input = made))
  }
  return input
}

/** Keys typed for a terminal while its view does not have the focus yet (an overlay's first frames: its view is made
 * once the dialog is drawn, and focused a frame after). A view showing the terminal takes them as typed into it; with
 * none yet, the next one takes them first. */
const typedBefore = new Map<number, string[]>()
const takers = new Map<number, (data: string) => void>()
export function typeBeforeView(terminal: number, data: string): void {
  const take = takers.get(terminal)
  if (take) return take(data)
  const held = typedBefore.get(terminal)
  if (held) held.push(data)
  else typedBefore.set(terminal, [data])
}
/** A terminal gone before a view of it was made: its early keys go too. */
export const dropTypedBefore = (terminal: number): void => void typedBefore.delete(terminal)

/** Terminals this page opened and has not shown yet: opening a tab is the gesture that sizes it, so its first attach
 * here takes the size (as `terminal.fit`), whoever has it, once the pane has a real size to give. */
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
  /** Why the daemon refused Run again, until the tab runs again. An agent's new session is offered by its own note. */
  refused: string | null
  /** Input that stopped short (a paste the program would not read), and why; it stays until the person types again. */
  cut: string | null
  dismissCut: () => void
  folder: string | null
  hostName: string
  run: () => void
  /** Run an agent again in a new session. */
  fresh: () => void
  close: () => void
  fit: () => void
}

/** A refusal's words, without the error's own name. */
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** The one notice the strip shows, most pressing first. */
export function noticeFor(n: NoticeInput): NoticeProps | null {
  const { tab, owner } = n
  const program = tab.argv ? ranLine(tab.argv) : 'the shell'
  const runAgain: NoticeAction[] = owner
    ? [
        { label: 'Run again', primary: true, onClick: n.run },
        { label: 'Close tab', ghost: true, onClick: n.close },
      ]
    : []
  // An ended agent run that had a session can also start a new one, unless the agent's own notice offers it.
  const a = tab.agent
  const ended: NoticeAction[] =
    owner && a?.freshOffer && !noteOffersFresh(a.why) ? [runAgain[0]!, { label: 'Start a new session', onClick: n.fresh }, runAgain[1]!] : runAgain
  if (n.trouble) return { tone: 'warn', title: 'This terminal cannot be shown right now', text: n.trouble, actions: [] }
  if (n.refused && owner) return { tone: 'warn', title: `${tab.title} did not run again`, text: n.refused, actions: ended }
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
      // An installer's tab says itself how it went, and what to do.
      if (tab.install) return null
      // A failed resume's own notice names the code and offers the ways on: one notice, not two. A guest gets no
      // agent notes, so it keeps this one.
      if (owner && a?.why === 'resumeFailed') return null
      const code = tab.state.code
      return {
        tone: code === 0 || code === null ? 'off' : 'error',
        title: `${tab.title} exited${code === null ? '' : ` (code ${code})`}`,
        text: 'The program finished. The tab stays so you can read the output.',
        actions: ended,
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

function xtermLook(look: Look, font: string, size: number, cursorBlink: boolean): XtermLook {
  return { theme: terminalTheme(palette(look)), font, size, cursorBlink }
}

/** The person is in this window: what it comes to show is what they asked for. A window in the background is not theirs now. */
const personHere = (): boolean => document.visibilityState === 'visible' && document.hasFocus()

/** The pane is drawn: not inside something hidden (a closed panel, a `hidden` slot). */
function onScreen(pane: HTMLElement): boolean {
  return typeof pane.checkVisibility !== 'function' || pane.checkVisibility()
}

export function TerminalView({
  session,
  tab,
  owner,
  look,
  folder,
  hostName = 'The host',
  active,
  onClose,
  onPath,
}: {
  session: Session
  tab: TabInfo | null
  owner: boolean
  look: Look
  folder: string | null
  hostName?: string
  /** This pane takes the keys when its tab has them (`focus.terminal`); a window's other panes never do. */
  active: boolean
  /** Closes a tab the way the tab list does; without it, the notice's Close tab closes it directly. */
  onClose?: (tab: TabInfo) => void
  /** Opens a file the person clicked in the text, by its path as `files.open` takes it. Without it, and for a guest, the
   * text has no links. */
  onPath?: (path: string, line?: number) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const ctl = useRef<{
    /** The xterm.js view, while the pane is on screen. */
    xterm: () => Xterm | null
    visible: VisibleTerminal
    measured: () => { cols: number; rows: number } | undefined
    /** Shows a run, or nothing; nothing lets the xterm.js view go. */
    show: (target: Target | null) => void
  } | null>(null)
  const [size, setSize] = useState<Size | null>(null)
  const [trouble, setTrouble] = useState<string | null>(null)
  /** Run again's refusal, with the terminal and run it was for: a new run clears it, and another tab shown in this
   * pane never shows it. */
  const [refused, setRefused] = useState<{ terminal: number; run: number; text: string } | null>(null)
  const [cut, setCut] = useState<{ terminal: number; text: string } | null>(null)
  /** The terminal a guest tried to type into; the notice shows while that terminal is shown. */
  const [typedOn, setTypedOn] = useState<number | null>(null)
  const [connection, setConnection] = useState<number | null>(session.client?.connection ?? null)
  /** The pane is on screen; hidden, it holds no xterm.js view and is not attached. Not known before it mounts: a pane
   * mounted inside something hidden must not attach once and then let go. */
  const [drawn, setDrawn] = useState(false)
  /** Counts xterm.js views made, so the keys are given again to a view made anew. */
  const [made, setMade] = useState(0)
  const project = tab?.project ?? null
  const projectRef = useRef(project)
  const activeRef = useRef(active)
  const titleRef = useRef('')
  const onPathRef = useRef(onPath)
  useEffect(() => {
    projectRef.current = project
    activeRef.current = active
    titleRef.current = tab?.title ?? ''
    onPathRef.current = onPath
  })
  const { termFont, termSize: base, cursorBlink } = useOwn()
  // The window's zoom step over the setting.
  const termSize = useSyncExternalStore(zoom.onChange, () => (project === null ? base : zoom.size(project, base)))
  const wanted = useMemo(() => xtermLook(look, termFont, termSize, cursorBlink), [look, termFont, termSize, cursorBlink])
  const lookRef = useRef(wanted)

  useEffect(() => {
    if (!host.current || !area.current) return
    const pane = area.current
    const hostEl = host.current
    const input = inputFor(session)
    const keys = new KeyOwner()
    let xterm: Xterm | null = null
    /** This pane's last good size: a pane hidden for a moment comes back at it. */
    let last: { cols: number; rows: number } | null = null
    // Only a pane that is laid out is measured: one with no size yet (just mounted, or hidden) would propose the
    // smallest terminal there is, and that would be sent as the size.
    const measured = () => {
      if (!xterm || pane.clientWidth < 1 || pane.clientHeight < 1) return undefined
      const m = xterm.measure()
      if (m) {
        last = m
        if (activeRef.current) Object.assign(viewportHint, m)
      }
      return m
    }
    /** The run of a terminal this connection has attached; input before that is refused, so it is held until then.
     * A new run (Run again) is a new attach: the daemon let the old run's viewers go. */
    let attached: Target | null = null
    let held: { target: Target; data: string[]; length: number; full: boolean } | null = null
    /** A connection to the daemon is up. Keys typed while it is not are dropped, never held: the terminal they were
     * typed at may be gone when it comes back (a stopped daemon restores a shell as a new one, run 1 again). */
    let live = session.client !== null
    const send = (terminal: number, data: string, paste?: boolean) => input.send(terminal, data, paste)
    /** The size the shown terminal has, and whose it is; null until its attach answers. */
    let sized: Size | null = null
    /** The person came to this tab, or gave it another place in the window, and its size was not looked at for that yet. An
     * attach that is only a new connection's is nobody's act. */
    let acted = false
    /** Takes the shown terminal's size for this window, where that is the person's act: for a tab opened here, and for a
     * size that nobody owns, when the window they are in shows the tab or gives it another place (ADR 0071). The daemon
     * changes nothing of a terminal that has this size already. */
    const takeSize = () => {
      if (!owner || !sized || !attached || !sameRun(attached, visible.target)) return
      const { terminal } = attached
      const opened = openedHere.has(terminal)
      const m = opened || acted ? measured() : undefined
      if (!m) return
      acted = false
      if (!opened && (sized.owner !== null || !personHere())) return
      openedHere.delete(terminal)
      visible.viewport(m.cols, m.rows)
      // Somebody may have taken it since this window heard that nobody has it.
      session.call('terminal.fit', opened ? { terminal } : { terminal, ifUnowned: true }).catch(() => {})
    }
    const visible = new VisibleTerminal({
      sink: {
        snapshot: (cols, rows, bytes) => xterm?.snapshot(cols, rows, bytes),
        output: (bytes) => xterm?.output(bytes),
        size: (cols, rows, o) => {
          xterm?.resize(cols, rows)
          sized = { cols, rows, owner: o }
          setSize(sized)
        },
        exit: () => {},
        trouble: setTrouble,
        clear: () => {
          xterm?.clear()
          xterm?.renew()
          sized = null
          setSize(null)
          setTrouble(null)
        },
      },
      viewport: () => measured() ?? last ?? { ...viewportHint },
      onError: (terminal, e) => {
        // Keys typed at a tab whose attach failed never run there later.
        if (held?.target.terminal === terminal) held = null
        setTrouble(e instanceof Error ? e.message : String(e))
      },
      onAttached: (target) => {
        attached = target
        takeSize()
        // Keys typed while this run was being attached, in order. Keys held for another tab (typed after a switch
        // away from this one) stay held for it.
        if (held && sameRun(held.target, target)) {
          if (held.data.length) send(target.terminal, held.data.join(''), !held.data.every(oneKey))
          held = null
        }
      },
    })
    /** `owned`: input already known to be the shown terminal's (typed before its view had the focus). */
    const onInput = (data: string, owned = false) => {
      // During a switch the terminal before is still drawn, and its program may take the mouse: a move over it is no input
      // of the tab that comes, whose shell would show it as typed.
      if (!owned && visible.ready === null && byMouse(data, keys.none)) return
      // The tab on screen, not the stream: during a switch's wait the old stream is still attached, and keys typed
      // then belong to the new tab. A key goes to the terminal that had the keys at keydown, or nowhere. Until the new
      // tab is attached, they wait (up to 1 Mi characters); leaving the tab first, or its attach failing, drops them.
      const target = owned ? visible.target : keys.route(visible.target)
      if (!target) {
        // The keys had just moved to another terminal (a panel's program, picked by its key): its view takes what was typed
        // before it took the focus, as typed into it; or this view does, once it shows that terminal.
        const to = live ? keys.elsewhere(visible.target) : null
        if (to !== null) typeBeforeView(to, data)
        return
      }
      if (!live) return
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
    }
    /** Input typed for the terminal this view shows before the view had the focus. */
    const typedHere = (data: string) => onInput(data, true)
    const mount = () => {
      if (xterm) return xterm
      const x = createXterm(hostEl, pane, lookRef.current, {
        zoom: (c) => {
          const p = projectRef.current
          if (p !== null) zoom[c](p)
        },
        ...(owner && onPathRef.current
          ? {
              paths: {
                asks: session,
                drawn: () => visible.drawn,
                look: async (terminal, words) => (await session.call('terminal.paths', { terminal, paths: words })).files,
                open: (path, line) => onPathRef.current?.(path, line),
              },
            }
          : {}),
      })
      x.onKey((e) => {
        if (e.type === 'keydown') keys.down(focus.terminal, visible.target)
        else if (e.type === 'keyup') keys.up()
      })
      if (owner) x.onInput((data) => onInput(data))
      xterm = x
      setMade((n) => n + 1)
      return x
    }
    const show = (target: Target | null) => {
      // Keys held for a tab that never attached are dropped when the person leaves it: they never run there later.
      if (held && !sameRun(held.target, target)) held = null
      if (target) mount()
      if (target && target.terminal !== visible.target?.terminal) acted = true
      visible.show(target)
      // Keys typed for this terminal before a view of it was made: first, ahead of anything typed into this view.
      for (const [t, take] of takers) if (take === typedHere && t !== target?.terminal) takers.delete(t)
      if (target && owner) {
        takers.set(target.terminal, typedHere)
        const before = typedBefore.get(target.terminal)
        typedBefore.delete(target.terminal)
        for (const data of before ?? []) typedHere(data)
      }
      if (!target && xterm) {
        // Hidden or empty: the view and its WebGL context go; the next show redraws from a snapshot.
        xterm.dispose()
        xterm = null
      }
    }
    ctl.current = { xterm: () => xterm, visible, measured, show }
    const offs: (() => void)[] = []
    offs.push(
      input.onCut((terminal, text) => {
        if (visible.target?.terminal === terminal) setCut({ terminal, text })
      }),
    )
    if (!owner) {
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
    // A click anywhere in the pane, below the last row too, is a person's act: this terminal gets the keys.
    const click = (e: MouseEvent) => {
      const terminal = visible.target?.terminal
      if (e.button === 0 && terminal !== undefined) focus.take(terminal)
    }
    // Files dropped on it: their paths, typed for the program. Most windows never see one.
    const dropped = (d: Dropped) => {
      const terminal = visible.target?.terminal
      if (terminal === undefined) return
      focus.take(terminal)
      const on = {
        terminal,
        title: titleRef.current,
        here: () => xterm !== null && visible.target?.terminal === terminal && focus.terminal === terminal && document.visibilityState === 'visible',
        paste: (text: string) => void (visible.target?.terminal === terminal && xterm?.paste(text)),
        focus: () => focus.take(terminal),
      }
      import('./drops.tsx').then(
        (m) => m.dropOn(session, on, d),
        () => toast(notLoaded('upload'), { error: true }),
      )
    }
    if (owner) offs.push(takesFiles(pane, () => visible.target !== null && live, dropped))
    pane.addEventListener('mousedown', click)
    offs.push(() => pane.removeEventListener('mousedown', click))
    offs.push(
      session.onClient((c) => {
        // A new connection has attached nothing yet; a lost one drops what was held for it.
        attached = null
        live = c !== null
        if (!c) held = null
        setConnection(c?.connection ?? null)
        visible.setClient(c)
      }),
    )
    visible.setClient(session.client)
    setDrawn(onScreen(pane))
    let timer: ReturnType<typeof setTimeout> | undefined
    /** The room the window gives this view, as last measured. */
    let place = ''
    const ro = new ResizeObserver(() => {
      // Hidden (display: none somewhere above) measures as nothing; the view goes until it is drawn again.
      setDrawn(onScreen(pane))
      clearTimeout(timer)
      timer = setTimeout(() => {
        const m = measured()
        if (!m) return
        visible.viewport(m.cols, m.rows)
        // Not for a notice that comes or goes above it, nor for what a lost connection shows: nobody moved anything.
        const now = `${hostEl.closest('.cb')?.clientWidth} ${hostEl.closest('.cb')?.clientHeight}`
        if (live && now !== place) {
          if (place !== '') acted = true
          place = now
        }
        takeSize()
      }, 100)
    })
    ro.observe(pane)
    return () => {
      clearTimeout(timer)
      ro.disconnect()
      for (const off of offs) off()
      for (const [t, take] of takers) if (take === typedHere) takers.delete(t)
      visible.dispose()
      xterm?.dispose()
      xterm = null
      ctl.current = null
    }
  }, [session, owner])

  const terminal = tab && attachable(tab) ? tab.terminal : null
  const run = tab?.run ?? 0
  /** The terminal this pane shows as last drawn: the keys moving to it keep the focus here. */
  const shownRef = useRef(terminal)
  useEffect(() => {
    shownRef.current = terminal
  })
  useEffect(() => {
    ctl.current?.show(terminal === null || !drawn ? null : { terminal, run })
  }, [terminal, run, drawn])

  useEffect(() => {
    const c = ctl.current
    // Nothing to give the keys to before the first view is made.
    if (!c || made === 0) return
    // A field that took focus meanwhile keeps it (a double click on a tab renames it: its first click asked for the keys),
    // and so does a splitter.
    const give = () => {
      const x = c.xterm()
      const field = document.activeElement?.matches('input, select, textarea:not(.xterm-helper-textarea), [contenteditable]')
      if (ctl.current === c && x && focus.terminal === terminal && !field && !focus.onSplitter) x.focus()
    }
    // Keys follow `focus`: this pane's view takes the browser's focus when its terminal has them, and gives it up
    // when they move elsewhere or go off.
    const apply = () => {
      const x = c.xterm()
      if (!x) return
      if (active && terminal !== null && focus.terminal === terminal) {
        // After the click's own focus changes settle: a closing dialog or menu gives focus back to its opener.
        requestAnimationFrame(() => c.xterm() === x && give())
      } else if (host.current?.contains(document.activeElement)) {
        // Not at once: the keys may have moved to the terminal this pane is about to show (a panel's program picked by its
        // key), and a blur now would leave them nowhere until it is drawn.
        requestAnimationFrame(() => {
          if (ctl.current !== c || c.xterm() !== x || (focus.terminal !== null && focus.terminal === shownRef.current)) return
          if (host.current?.contains(document.activeElement)) x.blur()
        })
      }
    }
    apply()
    if (active && terminal !== null) givers.set(terminal, give)
    const off = focus.onChange(apply)
    return () => {
      off()
      if (terminal !== null && givers.get(terminal) === give) givers.delete(terminal)
    }
  }, [terminal, active, made])

  useEffect(() => {
    lookRef.current = wanted
    const c = ctl.current
    const x = c?.xterm()
    if (!c || !x) return
    // A new font or size changes how many cells fit: the terminal is offered the new count, as on a resize.
    void x.setLook(wanted).then(() => {
      if (ctl.current !== c || c.xterm() !== x) return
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
        refused: refused && refused.terminal === tab.terminal && refused.run === tab.run ? refused.text : null,
        cut: cut !== null && cut.terminal === terminal ? cut.text : null,
        dismissCut: () => {
          setCut(null)
          focusTerminal(tab.terminal)
        },
        folder,
        hostName,
        run: () => {
          focusTerminal(tab.terminal)
          session.call('terminal.restart', { terminal: tab.terminal }).catch((e: unknown) => setRefused({ terminal: tab.terminal, run: tab.run, text: reasonOf(e) }))
        },
        fresh: () => {
          focusTerminal(tab.terminal)
          session.call('terminal.restart', { terminal: tab.terminal, fresh: true }).catch((e: unknown) =>
            setRefused({ terminal: tab.terminal, run: tab.run, text: reasonOf(e) }),
          )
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
