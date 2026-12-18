// The many-terminals test page: one project's layout drawn with the client's real TerminalView, `focus` and
// `ClientView`. The selected tab of the tab row in the middle (at first, eight panes split in two rows of four), the
// right and bottom panels beside it, the top overlay in a modal <dialog>; tabs that are not selected stay mounted in a
// hidden element, as a closed panel's panes are. It signs in like the app (main.tsx): a pairing link's secret from the
// fragment, then one owner Session. Nothing here ships.
//
// Opened as `/open?project=<id>#<secret>` for a project whose terminals are open already (the spec), or as
// `/open?n=11&folder=<abs path>#<secret>` to add the folder and open n shells first (the measuring script).
//
// The layout is the page's own: the daemon does not move panes or open overlays yet, so another window's split, move
// or overlay is played here (`harness.remote`, see moves.ts) on the same `Layout` the daemon will send. Terminals the
// daemon opens or closes join the tab row or leave the layout, as the daemon's own layout does.

import '@xterm/xterm/css/xterm.css'
import '../../src/app.css'
import './harness.css'
import {
  domTextOf,
  fps,
  gl,
  glReport,
  loseContext,
  longTasks,
  probe,
  rendererOf,
  resetFrames,
  term,
  textOf,
  viewOf,
} from './probe.ts'
import { Client } from '@agentloft/sdk/client.ts'
import type { Preset } from '@agentloft/sdk/commands.ts'
import { keyOf } from '@agentloft/sdk/layout.ts'
import type { Opener, ProjectId, Side, TabInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { TerminalItem as Item, TerminalLayout as Layout, TerminalTop as Top } from '@agentloft/sdk/layout.ts'
import { createView, type ClientView } from '@agentloft/sdk/view.ts'
import { useEffect, useInsertionEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { setWhere } from '../../src/keys.ts'
import { appearanceOf, DEFAULT_THEME, palette, type Look } from '../../src/look.ts'
import { redeemLink } from '../../src/session/pair.tsx'
import { Session } from '../../src/session/session.ts'
import { focus } from '../../src/terminal/focus.ts'
import { openedHere, TerminalView, viewportHint } from '../../src/terminal/TerminalView.tsx'
import { arrange, beside, dock, overlay, placed, tab, without } from './moves.ts'

const root = createRoot(document.getElementById('app')!)

// The link's query is gone once the secret is redeemed (the address becomes `/`): kept for reloads.
const query = new URLSearchParams(location.search)
for (const k of ['n', 'folder', 'project']) if (query.has(k)) sessionStorage.setItem(`harness.${k}`, query.get(k)!)
const N = Number(sessionStorage.getItem('harness.n') ?? 0)
const FOLDER = sessionStorage.getItem('harness.folder')
const PROJECT = sessionStorage.getItem('harness.project') as ProjectId | null

// --- The layout: the page's own, changed by the daemon's opens and closes and by `harness.remote`. ---

let layout: Layout | null = null
const layoutListeners = new Set<() => void>()
const setLayout = (l: Layout) => {
  layout = l
  for (const cb of layoutListeners) cb()
}
const onLayout = (cb: () => void) => {
  layoutListeners.add(cb)
  return () => void layoutListeners.delete(cb)
}

let view: ClientView | null = null
/** Bumped on every change of the view, for React. */
let viewRev = 0
const viewListeners = new Set<() => void>()

/** Terminals the view reported as drawn somewhere else than before, in order. */
const moved: number[] = []
/** `focus.terminal` after each change, in order. */
const focusLog: (number | null)[] = []
focus.onChange(() => focusLog.push(focus.terminal))

/** Each terminal's last state, for how it ended. */
const states = new Map<number, TabInfo['state']>()

/**
 * Makes the layout agree with the daemon's terminals: a closed one leaves it, a new one is a tab of its own, last. A
 * terminal that left is told to `focus` as the window tells it: what is shown in its place, and how it ended.
 */
function follow(tabs: readonly TabInfo[], me: Opener) {
  const terminals = tabs.map((t) => t.terminal)
  if (!layout) {
    if (N > 0 && terminals.length < N) return
    for (const t of tabs) states.set(t.terminal, t.state)
    setLayout(arrange(terminals, me))
    view = createView({ layout: () => layout!, onLayout, start: null, moved: (t) => void moved.push(t) })
    view.onChange(() => {
      viewRev++
      for (const cb of viewListeners) cb()
    })
    viewRev++
    for (const cb of viewListeners) cb()
    return
  }
  let l = layout
  const live = new Set(terminals)
  const gone = [...placed(l)].filter((t) => !live.has(t))
  for (const t of gone) l = without(l, t)
  for (const t of terminals) if (!placed(l).has(t)) l = tab(l, t)
  if (l !== layout) setLayout(l)
  for (const t of gone) {
    const state = states.get(t)
    // Gone while it ran: something closed it.
    focus.ended(t, view?.focused ?? null, state?.kind === 'exited' ? state.closed : true)
    states.delete(t)
  }
  for (const t of tabs) states.set(t.terminal, t.state)
}

// --- What the spec and the measuring script use. ---

/** Terminals whose pane is on screen now. */
const onScreen = () =>
  [...document.querySelectorAll<HTMLElement>('.pane[data-terminal]')]
    .filter((p) => typeof p.checkVisibility !== 'function' || p.checkVisibility())
    .map((p) => Number(p.dataset.terminal))

const apply = (change: (l: Layout) => Layout) => {
  if (layout) setLayout(change(layout))
}

const harness = {
  n: N,
  error: null as string | null,
  /** The project's terminals, in the daemon's order. */
  tabs: [] as number[],
  layout: () => layout,
  /** Another window's layout changes, as the daemon would send them. */
  remote: {
    set: (l: Layout) => setLayout(l),
    tab: (t: number) => apply((l) => tab(l, t)),
    beside: (t: number, anchor: number, side: Side) => apply((l) => beside(l, t, anchor, side)),
    dock: (t: number, zone: Zone) => apply((l) => dock(l, t, zone)),
    overlay: (t: number, opener: Opener) => apply((l) => overlay(l, t, opener)),
  },
  /** This window's view: a person's pick here. */
  view: () => (view ? { selected: view.selected, shown: { ...view.shown }, focused: view.focused } : null),
  show: (t: number) => view?.show(t),
  focus: () => focus.terminal,
  focusLog: () => [...focusLog],
  moved: () => [...moved],
  onScreen,
  /** Every terminal on screen shows its program's first screen. */
  ready: () => {
    const shown = onScreen()
    return shown.length > 0 && (N === 0 || shown.length >= Math.min(N, 11)) && shown.every((t) => (textOf(t) ?? '').length > 0)
  },
  /** What `t`'s view holds (scrollback and screen); null when no view shows it. */
  text: textOf,
  /** What the DOM renderer draws for `t`; null when it does not draw it. */
  domText: domTextOf,
  /** How many xterm.js views show `t` (one at most). */
  views: (t: number) => document.querySelectorAll(`.pane[data-terminal="${t}"] .xterm`).length,
  hasView: (t: number) => viewOf(t) !== null,
  renderer: rendererOf,
  gl: glReport,
  loseContext,
  /** This device's key preset. */
  preset: (p: Preset) => setWhere({ preset: p }),
  // The measuring script's.
  overlay: (open: boolean) => {
    const d = document.querySelector<HTMLDialogElement>('dialog.overlay')
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  },
  stats: () => ({
    n: N,
    gl: glReport(),
    fps: fps(),
    longTaskMs: Math.round(longTasks.reduce((s, l) => s + l.duration, 0)),
    terminals: harness.tabs.map((t) => {
      const x = term(t)
      return {
        terminal: t,
        renderer: rendererOf(t),
        attachMs: x.drawnAt !== undefined && x.mountAt !== undefined ? Math.round(x.drawnAt - x.mountAt) : null,
        callMs: x.attachDoneAt !== undefined && x.attachCallAt !== undefined ? Math.round(x.attachDoneAt - x.attachCallAt) : null,
        prompt: x.prompt ?? false,
        bytes: x.bytes,
      }
    }),
  }),
  /** The end of a terminal's output, as text. */
  tail: (t: number) => term(t).tail,
  /** Types `data` into every terminal through the session (not the keyboard): the output test. */
  send: (data: string) => Promise.all(harness.tabs.map((t) => session.call('terminal.input', { terminal: t, data }))),
  bytes: () => harness.tabs.reduce((s, t) => s + term(t).bytes, 0),
  resetFrames,
  longTasks: () => longTasks.length,
  glCanvases: () => gl.length,
}
declare global {
  interface Window {
    harness: typeof harness
  }
}
window.harness = harness

const session = new Session({
  url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
  role: 'owner',
  keys: localStorage,
  flags: sessionStorage,
  reload: () => location.reload(),
  connect: async (url, token) => probe(await Client.connect(url, token)),
})

// --- Drawing it. ---

interface Ctx {
  tabs: ReadonlyMap<number, TabInfo>
  look: Look
  folder: string | null
}

function Slot({ terminal, place, ctx }: { terminal: number; place: string; ctx: Ctx }) {
  const slot = useRef<HTMLElement>(null)
  // Before TerminalView's own effects (insertion effects run before every other effect): the mount, for attach times.
  useInsertionEffect(() => {
    term(terminal).mountAt ??= performance.now()
  }, [terminal])
  useEffect(() => {
    // A click in the pane is a person's pick here: the view chooses it (TerminalView gives it the keys).
    const pick = () => view?.show(terminal)
    const el = slot.current
    el?.addEventListener('mousedown', pick)
    return () => el?.removeEventListener('mousedown', pick)
  }, [terminal])
  const settings = session.view.model?.settings ?? null
  return (
    <section className="slot-h" aria-label={`${place} t${terminal}`} ref={slot}>
      <header>
        {place} · t{terminal}
      </header>
      <TerminalView
        session={session}
        tab={ctx.tabs.get(terminal) ?? null}
        owner
        active
        look={ctx.look}
        settings={settings}
        folder={ctx.folder}
      />
    </section>
  )
}

function Tree({ item, ctx, shown }: { item: Top | Item; ctx: Ctx; shown: Readonly<Record<string, string>> }) {
  if (item.kind === 'pane') return <Slot terminal={item.terminal} place="tab" ctx={ctx} />
  if (item.kind === 'split')
    return (
      <div className={`split ${item.axis}`}>
        {item.children.map((c) => (
          <Tree key={keyOf(c)} item={c} ctx={ctx} shown={shown} />
        ))}
      </div>
    )
  const pick = shown[item.id] ?? keyOf(item.members[0]!)
  return (
    <div className="group">
      {item.members.map((m) => (
        <div key={keyOf(m)} className="member" hidden={keyOf(m) !== pick}>
          <Tree item={m} ctx={ctx} shown={shown} />
        </div>
      ))}
    </div>
  )
}

function Harness() {
  const status = useSyncExternalStore(session.subscribe, session.getView)
  const model = status.model
  const l = useSyncExternalStore(onLayout, () => layout)
  useSyncExternalStore(
    (cb) => {
      viewListeners.add(cb)
      return () => void viewListeners.delete(cb)
    },
    () => viewRev,
  )
  const opened = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const settings = model?.settings ?? null
  const theme = settings?.theme ?? DEFAULT_THEME
  const scheme = settings?.scheme ?? 'system'
  const look: Look = useMemo(() => ({ theme, scheme }), [theme, scheme])
  const project = PROJECT ?? model?.projects[0]?.id ?? null

  // The measuring script's start: add the folder and open N shells, one at a time, as a person opening tabs would.
  useEffect(() => {
    if (status.status.kind !== 'live' || !model || opened.current || PROJECT !== null || N === 0) return
    opened.current = true
    session.setAppearance(appearanceOf(palette(look)))
    void (async () => {
      try {
        const id = model.projects[0]?.id ?? (await session.call('project.add', { folder: FOLDER! })).id
        const have = (model.tabs[id] ?? []).length
        for (let i = have; i < N; i++) {
          const { terminal } = await session.call('terminal.open', {
            project: id,
            launch: { kind: 'shell' },
            title: `h${i + 1}`,
            cols: viewportHint.cols,
            rows: viewportHint.rows,
          })
          openedHere.add(terminal)
        }
      } catch (e) {
        harness.error = String(e)
      }
    })()
  }, [status.status.kind, model, look])

  const tabs = useMemo(() => (project && model ? (model.tabs[project] ?? []) : []), [model, project])
  const connection = session.client?.connection ?? 0
  useEffect(() => {
    if (status.status.kind !== 'live' || !project) return
    harness.tabs = tabs.map((t) => t.terminal)
    if (PROJECT !== null) session.setAppearance(appearanceOf(palette(look)))
    follow(tabs, { kind: 'client', connection })
  }, [tabs, project, status.status.kind, connection, look])

  const top = l?.overlays.at(-1)?.terminal ?? null
  useEffect(() => {
    const d = dialog.current
    if (!d) return
    if (top !== null && !d.open) d.showModal()
    if (top === null && d.open) d.close()
  }, [top])

  if (!model || !l) return <p className="harness-status">{status.status.kind}…</p>
  const ctx: Ctx = {
    tabs: new Map(tabs.map((t) => [t.terminal, t])),
    look,
    folder: model.projects.find((p) => p.id === project)?.folder ?? FOLDER,
  }
  const shown = view?.shown ?? {}
  const selected = view?.selected ?? null
  return (
    <div className="harness">
      <div className="main">
        {l.main.map((t) => (
          <div key={keyOf(t)} className="tab" hidden={keyOf(t) !== selected}>
            <Tree item={t} ctx={ctx} shown={shown} />
          </div>
        ))}
      </div>
      <div className="right" hidden={l.right.length === 0}>
        {l.right.map((d) => (
          <Slot key={d.terminal} terminal={d.terminal} place="right" ctx={ctx} />
        ))}
      </div>
      <div className="bottom" hidden={l.bottom.length === 0}>
        {l.bottom.map((d) => (
          <Slot key={d.terminal} terminal={d.terminal} place="bottom" ctx={ctx} />
        ))}
      </div>
      <dialog className="overlay" ref={dialog} aria-label="Overlay terminal" onCancel={(e) => e.preventDefault()}>
        {top !== null ? <Slot key={top} terminal={top} place="overlay" ctx={ctx} /> : null}
      </dialog>
    </div>
  )
}

async function boot(): Promise<void> {
  if (location.pathname === '/open') {
    const result = await redeemLink('pair', { here: location, history, keys: localStorage })
    if (!result.ok) {
      harness.error = `redeem: ${result.reason}`
      root.render(<p className="harness-status">The link failed: {result.reason}</p>)
      return
    }
  }
  session.start()
  root.render(<Harness />)
}

void boot()
