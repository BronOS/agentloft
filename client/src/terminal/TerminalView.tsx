// The shown tab's terminal: one xterm.js view, the notices above it, and the attachment to the daemon.

import type { Settings, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { terminalTheme, palette, type Look } from '../look.ts'
import type { Session } from '../session/session.ts'
import { Notice, type NoticeAction, type Tone } from '../ui/kit.tsx'
import { VisibleTerminal } from './visible.ts'
import { createXterm, type Xterm, type XtermLook } from './xterm.ts'

/** The last viewport measured from a laid-out pane, for a new terminal's first size (`terminal.open` needs one before
 * any view). */
export const viewportHint = { cols: 100, rows: 30 }

/** Terminals this page opened and has not shown yet: opening a tab is the gesture that sizes it, so its first attach
 * here takes the size (as `terminal.fit`), once the pane has a real size to give. */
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
  folder: string | null
  hostName: string
  run: () => void
  close: () => void
  fit: () => void
}

/** The one notice the strip shows, most pressing first. */
export function noticeFor(n: NoticeInput): NoticeProps | null {
  const { tab, owner } = n
  const program = tab.argv?.join(' ') ?? 'the shell'
  const runAgain: NoticeAction[] = owner
    ? [
        { label: 'Run again', primary: true, onClick: n.run },
        { label: 'Close tab', ghost: true, onClick: n.close },
      ]
    : []
  if (n.trouble) return { tone: 'warn', title: 'This terminal cannot be shown right now', text: n.trouble, actions: [] }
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
}: {
  session: Session
  tab: TabInfo | null
  owner: boolean
  look: Look
  settings: Settings | null
  folder: string | null
  hostName?: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const ctl = useRef<{ xterm: Xterm; visible: VisibleTerminal; measured: () => { cols: number; rows: number } | undefined } | null>(null)
  const [size, setSize] = useState<Size | null>(null)
  const [trouble, setTrouble] = useState<string | null>(null)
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
    let attached: number | null = null
    const takeSize = () => {
      const terminal = attached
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
      onError: (_, e) => setTrouble(e instanceof Error ? e.message : String(e)),
      onAttached: (terminal) => {
        attached = terminal
        if (owner) takeSize()
      },
    })
    ctl.current = { xterm, visible, measured }
    const offs: (() => void)[] = []
    if (owner) {
      xterm.onInput((data) => {
        const terminal = visible.stream?.terminal
        if (terminal !== undefined) session.call('terminal.input', { terminal, data }).catch(() => {})
      })
    } else {
      // A guest's keys never reach the program; the first one says why. Keys typed at the page itself count too: a
      // click below the terminal's last row leaves focus on the page.
      const said = (e: Event) => {
        const at = e.target instanceof Node ? e.target : null
        if (at !== document.body && !pane.contains(at)) return
        if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey || MODIFIERS.has(e.key))) return
        setTypedOn(visible.stream?.terminal ?? null)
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
    ctl.current?.visible.show(terminal === null ? null : { terminal, run })
  }, [terminal, run])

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
        folder,
        hostName,
        run: () => void session.call('terminal.restart', { terminal: tab.terminal }).catch((e: unknown) => setTrouble(String(e))),
        close: () => void session.call('terminal.close', { terminal: tab.terminal }).catch((e: unknown) => setTrouble(String(e))),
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
