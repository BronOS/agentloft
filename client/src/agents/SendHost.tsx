// The main window's "Send to agent": a page's ask opens one popover beside its view; the person picks an agent of
// this project and presses Send. The page hears that the text was sent, or that it was not (cancelled, limited); what
// became of it after Send comes from the daemon on this connection and is shown in the popover, once. A reload drops
// the popover, not the send: the daemon keeps it and tells the plugin.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { PluginErrorCode, ProjectInfo, QueuedSend, SendTo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, createElement, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { HereContext, useApp, why } from '../context.ts'
import { hideOverlays } from '../main/Overlays.tsx'
import { toast } from '../ui/toast.tsx'
import { Opens } from './opens.ts'
import { viewportHint } from '../terminal/TerminalView.tsx'
import type { SendPanel, SendPanelProps } from './SendPanel.tsx'
import { dropWords, heldByPerson, nameOf, refuseWords, type NewTab, type SendKind, type SendOutcome, type SendTarget } from './sendWords.ts'
import { statusFromWire } from './status.ts'

/** The popover, once it is here: fetched with the first ask. Not a Suspense, as in ../files/FilePane.tsx. */
let panel: typeof SendPanel | null = null
let coming: Promise<void> | null = null
const waiting = new Set<() => void>()

export function loadPanel(): Promise<void> {
  return (coming ??= import('./SendPanel.tsx')
    .then(
      (m) => m.SendPanel,
      // A daemon updated meanwhile serves another one.
      () => NoPanel,
    )
    .then((shows) => {
      panel = shows
      for (const l of waiting) l()
    }))
}

function Panel(p: SendPanelProps): ReactNode {
  useEffect(() => void loadPanel(), [])
  const shows = useSyncExternalStore(
    (l) => {
      waiting.add(l)
      return () => void waiting.delete(l)
    },
    () => panel,
  )
  return shows && createElement(shows, p)
}

/** The panel did not come: nothing can be sent, and the page hears so. */
function NoPanel({ onClose }: SendPanelProps): ReactNode {
  const close = useRef(onClose)
  useEffect(() => {
    toast('Not sent: agentloft was updated or stopped while this page was open. Reload the page.', { error: true })
    close.current()
  }, [])
  return null
}

/** What a page hears: null when the text was sent; else why not. */
export type SendAnswer = { code: string; reason?: string } | null
/** The codes a page may hear (the plugin API's); a daemon error with another code is told as `fallback`. */
const PAGE_CODES: ReadonlySet<string> = new Set(['refused', 'badParams', 'limited', 'failed', 'timeout', 'cancelled', 'unavailable'] satisfies PluginErrorCode[])

function failure(e: unknown, fallback: string): { code: string; reason?: string } {
  if (!(e instanceof ProtocolError) || !PAGE_CODES.has(e.code)) return { code: fallback }
  return { code: e.code, ...(e.reason ? { reason: e.reason } : {}) }
}

/** Outcomes kept for a send whose answer has not come yet; every window hears every send's, so only the newest few. */
const EARLY_MAX = 32

export function keepEarly<T>(m: Map<string, T>, send: string, outcome: T): void {
  m.set(send, outcome)
  for (const old of m.keys()) {
    if (m.size <= EARLY_MAX) break
    m.delete(old)
  }
}

/** `signal`: the page gave up on the ask (its deadline passed); the popover closes then, unless it was sent. */
/** A press whose line beside the button changed after the window showed it: nothing went. */
const CHANGED = 'Not sent: the line beside Send to has changed. Read it, then press again.'
/** A press with no line beside the button whose answer brought one: the person never saw it. */
const UNSHOWN = 'Not sent: the view asked to type a line that is not shown beside Send to. Use ▾ to see it before sending.'

export type AskSend = (placement: number, plugin: string, ask: { text?: string; typed?: string; to?: number }, signal?: AbortSignal) => Promise<SendAnswer>

/** How a view frame asks; null where there is no popover (a guest's window, Settings). */
export const SendToAgent = createContext<AskSend | null>(null)

/** A view's own "Send to" button: its default target, sent to at a press, or the picker for another. */
export interface SplitSend {
  /** The agent tabs that can be sent to now. */
  targets: readonly SendTarget[]
  /** The agents a new tab can start. */
  kinds: readonly SendKind[]
  /** Sends the backend's text to `to`, telling the outcome in a toast. */
  press: (placement: number, plugin: string, to: SendTo) => Promise<void>
  /** Opens the picker for the view, its default checked; nothing checked when that tab is gone. */
  pick: (placement: number, plugin: string, dflt: SendTo) => void
  /** The agent this window sent to last: core's own sends share it. */
  last: () => number | null
  sentTo: (terminal: number) => void
  /** Opens a new agent tab for a text. */
  openTab: (to: NewTab) => Promise<number>
}

/** Null where there is no popover (a guest's window, Settings). */
export const SendSplit = createContext<SplitSend | null>(null)

interface Asking {
  key: number
  placement: number
  plugin: string
  text: string | null
  /** The line typed after the text, as the person's own words: the page's or the backend's, shown read only. */
  typed: string | null
  /** The send's id: minted by `agents.sendText` for the plugin's text, else given by `agents.send`. */
  send: string | null
  preselect: number | null
  /** The view's own default, for the picker opened from its button. */
  dflt: SendTo | null
  /** Its default tab is gone: nothing is checked for the person. */
  none: boolean
  /** Opened by the view's ▾ (the person's click), not asked by its page: the picker opens under that ▾. */
  fromButton: boolean
  sent: SendTarget | null
  /** Sent, and what the daemon did with it at once has not reached this window yet (see `settled`). */
  settling: boolean
  outcome: SendOutcome | null
  settle: ((a: SendAnswer) => void) | null
}

/** Calls `onChange` when a view's frame is shown or hidden, added or taken away. */
function watchFrames(onChange: () => void): () => void {
  const mo = new MutationObserver(onChange)
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] })
  return () => mo.disconnect()
}

const within = (host: Element | null, node: ReactNode): ReactNode => (host ? createPortal(node, host) : node)

export const outcomeOf = (d: { outcome: string; reason?: string }): SendOutcome =>
  d.outcome === 'delivered' ? { kind: 'delivered', at: new Date() } : d.outcome === 'refused' ? { kind: 'refused', reason: d.reason ?? '' } : { kind: 'dropped', reason: d.reason ?? '' }

/** A button's send, by id, until its outcome: told in a toast. */
interface Pressed {
  title: string
  text: string
  told: boolean
  placement: number
  /** Sent, and what the daemon did with it at once has not reached this window yet (see `settled`). */
  settling: boolean
  /** The new tab the press opened for it, closed again when the text does not go in at once. */
  opened: number | null
}

export function SendHost({
  project,
  tabs,
  start,
  off = false,
  kinds = [],
  children,
}: {
  project: ProjectInfo | null
  tabs: readonly TabInfo[]
  /** The New tab menu's first agent entry, offered when no agent is here. */
  start?: { label: string; run: () => void } | null
  /** A guest's window: no popover, and a page's ask is refused there. */
  off?: boolean
  /** The agents a new tab can start for a text. */
  kinds?: readonly SendKind[]
  children: ReactNode
}): ReactNode {
  const { session } = useApp()
  const [asking, setAsking] = useState<Asking | null>(null)
  // The ask as the handlers read it: set by them at once, and kept in step with each render.
  const now = useRef<Asking | null>(null)
  useLayoutEffect(() => {
    now.current = asking
  })
  const here = useContext(HereContext)
  const [opens] = useState(() => new Opens())
  /**
   * A send core made from a view in an overlay was delivered: the view is closed (not sent out of sight, so the next
   * press opens it afresh), the overlays go out of sight and the agent's tab is shown, as the person's work there is
   * done. Else nothing changes. Only for a send its agent took at once (see `settled`): one
   * that waited behind a working agent, the person's draft or turn, or a new tab is delivered later, when they may be
   * doing something else.
   */
  const leave = (placement: number, terminal: number): boolean => {
    if (!document.querySelector(`.vframe[data-placement="${placement}"]`)?.closest('dialog.ovl')) return false
    hideOverlays()
    if (project) {
      void session.call('view.close', { project: project.id, placement }).catch(() => {})
      here?.pick(project.id, terminal)
    }
    return true
  }
  // The outcomes' listener lives as long as the connection: it reads the window as it is now.
  const leaveNow = useRef(leave)
  useLayoutEffect(() => {
    leaveNow.current = leave
  })
  // The popover stays with the view that asked: while that view's frame is hidden (another tab is shown), so is it.
  const askedBy = asking?.placement ?? null
  const away = useSyncExternalStore(watchFrames, () => askedBy !== null && document.querySelector<HTMLElement>(`.vframe[data-placement="${askedBy}"]`)?.hidden === true)
  // And it goes with that view: once the frame it was shown beside is taken away (the view closed, or the window went
  // to another project), the popover closes. Before Send that is a Cancel; after it, the daemon keeps the text.
  const there = useSyncExternalStore(watchFrames, () => askedBy !== null && document.querySelector(`.vframe[data-placement="${askedBy}"]`) !== null)
  const seen = useRef<number | null>(null)
  // Each ask on its own, a second from the same view included.
  const askKey = asking?.key ?? null
  useEffect(() => {
    const a = now.current
    if (!a || a.key !== askKey) return
    if (there) seen.current = a.key
    else if (seen.current === a.key) {
      if (!a.sent) {
        a.settle?.({ code: 'cancelled' })
        if (a.send) void session.call('agents.cancel', { send: a.send }).catch(() => {})
      }
      now.current = null
      setAsking(null)
    }
  }, [there, askKey, session])
  // A view in an overlay: the overlay is a modal dialog, which leaves everything outside it inert, so the popover is
  // drawn inside it.
  const overlay = useSyncExternalStore(watchFrames, () =>
    askedBy === null ? null : (document.querySelector(`.vframe[data-placement="${askedBy}"]`)?.closest<HTMLDialogElement>('dialog.ovl') ?? null),
  )
  /** Outcomes that came before their send's answer, by send id. */
  const early = useRef(new Map<string, SendOutcome>())
  const keys = useRef(0)
  /** The sends of a view's button, by id: their outcomes are told in a toast. */
  const pressed = useRef(new Map<string, Pressed>())
  /** The agent this window sent to last: the next ask preselects it. */
  const lastTo = useRef<number | null>(null)

  const targets: SendTarget[] = useMemo(
    () =>
      tabs
        .filter((t) => t.agent && (t.state.kind === 'running' || t.state.kind === 'resuming'))
        .map((t) => ({ terminal: t.terminal, title: t.title, mark: t.agent!.mark, model: t.agent!.model ?? null, status: statusFromWire(t.agent!.status), why: t.agent!.why ?? null })),
    [tabs],
  )
  // The agent tabs as the window last drew them, for words chosen after a wait.
  const targetsNow = useRef(targets)
  useLayoutEffect(() => {
    targetsNow.current = targets
  })

  /**
   * Resolves once what the daemon did with a send at once has reached this window. The daemon settles a send right
   * after its answer, before it reads this connection's next request: a refusal, or a delivery to an agent that took
   * the text at once, is an outcome queued before the answer to any later call. So an outcome heard by then came at
   * once; with none, the text waits in the queue. Any later call would do: the queue's list is one with no effect, and
   * it tells what waits there. Null when it could not be read.
   */
  const settled = (terminal: number): Promise<readonly QueuedSend[] | null> =>
    session.call('agents.queue', { terminal }).then(
      (r) => r.queued ?? null,
      () => null,
    )
  /** Closes again a new tab opened for a text that did not go in. */
  const closeOpened = (terminal: number | null) => {
    if (terminal !== null) void session.call('terminal.close', { terminal }).catch(() => {})
  }

  // The outcomes of this connection's sends.
  useEffect(() => {
    let offOutcomes: (() => void) | null = null
    const watch = (c: typeof session.client) => {
      offOutcomes?.()
      offOutcomes = c
        ? c.on('agents.outcome', (d) => {
            const a = now.current
            const p = pressed.current.get(d.send)
            if (p) {
              p.told = true
              pressed.current.delete(d.send)
              const o = outcomeOf(d)
              // Heard while settling: the daemon did this at once.
              const closed = p.settling && o.kind !== 'delivered' && p.opened !== null
              if (closed) void session.call('terminal.close', { terminal: p.opened! }).catch(() => {})
              const again = closed ? ' The new tab is closed again.' : ''
              if (o.kind === 'delivered') {
                toast(`Delivered to ${p.title}`)
                if (p.settling) leaveNow.current(p.placement, d.terminal)
              } else if (o.kind === 'refused') {
                const w = refuseWords(o.reason, p.text, p.title)
                toast(`${w.head}. ${w.why}${again}`, { error: true })
              } else if (o.kind === 'dropped') toast(`Not sent: ${dropWords(o.reason, p.title)}${again}`, { error: true })
              return
            }
            // While its send settles, the ask's outcome is the settling's to tell.
            if (a?.send === d.send && a.sent && !a.settling) setAsking((x) => (x && x.key === a.key ? { ...x, outcome: outcomeOf(d) } : x))
            else keepEarly(early.current, d.send, outcomeOf(d))
          })
        : null
    }
    watch(session.client)
    const offClient = session.onClient(watch)
    return () => {
      offClient()
      offOutcomes?.()
    }
  }, [session])

  /** A page's or the window's choice, only when it names an agent here. */
  const valid = (t: number | undefined) => (t !== undefined && targets.some((x) => x.terminal === t) ? t : null)
  const update = (key: number, f: (a: Asking) => Asking) => setAsking((a) => (a && a.key === key ? f(a) : a))

  /** Ends the ask before Send: the page hears why, and a text the backend already gave is cancelled with it. */
  const drop = (a: Asking, answer: SendAnswer) => {
    a.settle?.(answer)
    if (a.send && !a.sent) void session.call('agents.cancel', { send: a.send }).catch(() => {})
  }

  const ask = (
    placement: number,
    plugin: string,
    req: { text?: string; typed?: string; to?: number; dflt?: SendTo; own?: boolean },
    signal?: AbortSignal,
  ): Promise<SendAnswer> => {
    if (signal?.aborted) return Promise.resolve({ code: 'cancelled' })
    // A page's asks are limited; the person's own click on a view's button is not.
    if (!req.own && !opens.take(placement, Date.now())) return Promise.resolve({ code: 'limited' })
    const before = now.current
    if (before && !before.sent) drop(before, { code: 'cancelled' })
    const key = ++keys.current
    return new Promise<SendAnswer>((settle) => {
      const dfltTab = req.dflt && 'terminal' in req.dflt ? req.dflt.terminal : undefined
      const none = dfltTab !== undefined && valid(dfltTab) === null
      const preselect = req.dflt ? valid(dfltTab) : (valid(req.to) ?? valid(lastTo.current ?? undefined))
      const a: Asking = { key, placement, plugin, text: req.text ?? null, typed: req.typed ?? null, send: null, preselect, dflt: req.dflt ?? null, none, fromButton: !!req.own, sent: null, settling: false, outcome: null, settle }
      now.current = a
      setAsking(a)
      // The page gave up on it: before Send the ask ends as a Cancel; after it, the text has gone and stays.
      signal?.addEventListener(
        'abort',
        () => {
          const x = now.current
          if (x?.key !== key || x.sent) return
          drop(x, { code: 'cancelled' })
          now.current = null
          setAsking(null)
        },
        { once: true },
      )
      if (req.text !== undefined) return
      session.call('agents.sendText', { placement }).then(
        (r) => {
          // The ask ended while the backend gave its text: the minted send is nobody's.
          if (now.current?.key !== key) void session.call('agents.cancel', { send: r.send }).catch(() => {})
          // The page's own line, when it gave one, else the backend's.
          else update(key, (x) => ({ ...x, text: r.text, typed: x.typed ?? r.typed ?? null, send: r.send }))
        },
        (e: unknown) => {
          settle(failure(e, 'unavailable'))
          toast(`${plugin} gave no text: ${why(e)}`, { error: true })
          setAsking((x) => (x?.key === key ? null : x))
        },
      )
    })
  }

  /**
   * Whether a click is on the ask now asked, with the text it shows. A page's new ask takes `now` at once, before the
   * popover is drawn again: a click in between is the shown text's, and sends nothing.
   */
  const current = (shown: Asking): Asking | null => {
    const a = now.current
    return a && a.key === shown.key && a.text === shown.text ? a : null
  }

  const onSend = (shown: Asking, terminal: number) => {
    const a = current(shown)
    const target = targets.find((x) => x.terminal === terminal)
    // Sent already: a second click sends nothing more.
    if (!a || a.text === null || !target || a.sent) return
    lastTo.current = terminal
    const sent = { ...a, sent: target, settling: true }
    now.current = sent
    setAsking(sent)
    session.call('agents.send', { terminal, text: a.text, placement: a.placement, ...(a.send ? { send: a.send } : {}), ...(a.typed !== null ? { typed: a.typed } : {}) }).then(
      (r) => {
        a.settle?.(null)
        // The id is the ask's at once: its outcome may come before the popover draws again.
        if (now.current?.key === a.key) now.current = { ...now.current, send: r.send }
        update(a.key, (x) => ({ ...x, send: r.send, settle: null }))
        return settled(terminal).then(() => afterSettling(a.key, r.send, nameOf(targets, target), terminal, null))
      },
      (e: unknown) => {
        a.settle?.(failure(e, 'refused'))
        toast(`Not sent: ${why(e)}`, { error: true })
        setAsking((x) => (x?.key === a.key ? null : x))
      },
    )
  }

  /**
   * The popover's send has settled: a text its agent took at once, from a view in an overlay, closes the overlay and
   * shows the tab; else the popover tells what became of it. A new tab opened for a text that did not go in is closed
   * again.
   */
  const afterSettling = (key: number, send: string, title: string, terminal: number, opened: number | null) => {
    const got = early.current.get(send)
    early.current.delete(send)
    if (got && got.kind !== 'delivered') closeOpened(opened)
    const a = now.current
    if (a?.key !== key) return
    if (got?.kind === 'delivered' && leave(a.placement, terminal)) {
      toast(`Delivered to ${title}`)
      now.current = null
      return setAsking(null)
    }
    now.current = { ...a, settling: false }
    update(key, (x) => ({ ...x, settling: false, outcome: x.outcome ?? got ?? { kind: 'waiting' } }))
  }

  const label = (agent: string) => kinds.find((k) => k.agent === agent)?.label ?? agent
  const openTab = async (to: NewTab): Promise<number> => {
    if (!project) throw new Error('no project')
    const r = await session.call('terminal.open', {
      project: project.id,
      launch: { kind: 'agent', agent: to.agent, ...(to.model ? { model: to.model } : {}) },
      cols: viewportHint.cols,
      rows: viewportHint.rows,
    })
    return r.terminal
  }

  const onSendNew = (shown: Asking, to: NewTab) => {
    const a = current(shown)
    // Sent already: a second click opens no second tab.
    if (!a || a.text === null || a.sent) return
    const kind = kinds.find((k) => k.agent === to.agent)
    const target: SendTarget = { terminal: -1, title: `the new ${label(to.agent)} tab`, mark: kind?.mark ?? '', status: 'starting' }
    const sent = { ...a, sent: target, settling: true }
    now.current = sent
    setAsking(sent)
    const fail = (e: unknown) => {
      a.settle?.(failure(e, 'failed'))
      if (a.send) void session.call('agents.cancel', { send: a.send }).catch(() => {})
      toast(`Not sent: ${why(e)}`, { error: true })
      setAsking((x) => (x?.key === a.key ? null : x))
    }
    openTab(to).then((terminal) => {
      update(a.key, (x) => ({ ...x, sent: { ...target, terminal } }))
      session.call('agents.send', { terminal, text: a.text!, placement: a.placement, ...(a.send ? { send: a.send } : {}), ...(a.typed !== null ? { typed: a.typed } : {}) }).then(
        (r) => {
          a.settle?.(null)
          if (now.current?.key === a.key) now.current = { ...now.current, send: r.send }
          update(a.key, (x) => ({ ...x, send: r.send, settle: null }))
          return settled(terminal).then(() => afterSettling(a.key, r.send, target.title, terminal, terminal))
        },
        (e: unknown) => {
          a.settle?.(failure(e, 'refused'))
          if (a.send) void session.call('agents.cancel', { send: a.send }).catch(() => {})
          closeOpened(terminal)
          toast(`Not sent to ${target.title}: ${why(e)}. The new tab is closed again.`, { error: true })
          setAsking((x) => (x?.key === a.key ? null : x))
        },
      )
    }, fail)
  }

  const press = async (placement: number, plugin: string, to: SendTo) => {
    const tab = 'terminal' in to ? targets.find((x) => x.terminal === to.terminal) : undefined
    if ('terminal' in to && !tab) return void toast('Not sent: the tab is closed.', { error: true })
    let got: { text: string; send: string; typed?: string }
    // The line shown beside the button, which the press types: the daemon refuses it if the view's has changed since.
    const shown = to.typed
    try {
      got = await session.call('agents.sendText', { placement, press: shown !== undefined ? { typed: shown } : {} })
    } catch (e) {
      if ((e as { reason?: string }).reason === 'changed') toast(CHANGED, { error: true })
      else toast(`${plugin}: ${why(e)}`, { error: true })
      return
    }
    // Exactly the line shown: never another, none where one was shown, and none where none was.
    if (got.typed !== shown) {
      void session.call('agents.cancel', { send: got.send }).catch(() => {})
      toast(shown === undefined ? UNSHOWN : CHANGED, { error: true })
      return
    }
    const p: Pressed = { title: '', text: got.text, told: false, placement, settling: true, opened: null }
    try {
      let terminal: number
      if (tab) {
        terminal = tab.terminal
        p.title = nameOf(targets, tab)
      } else if ('newTab' in to) {
        const n = to.newTab
        p.title = `the new ${label(n.agent)} tab`
        terminal = await openTab({ agent: n.agent, ...(n.model && n.model !== 'default' ? { model: n.model } : {}) })
        p.opened = terminal
      } else return

      // Its outcomes are told from here on, by the outcomes' listener.
      keepEarly(pressed.current, got.send, p)
      // The line shown beside the button, and only that: with none shown, none (the backend's goes only with the
      // picker, which shows it).
      await session.call('agents.send', { terminal, text: got.text, placement, send: got.send, ...(shown !== undefined ? { typed: shown } : {}) })
      const queue = await settled(terminal)
      p.settling = false
      if (p.told) return
      // Queued: the person's draft, or the turn they just started, holds it until it is sent or cleared, or ends; else
      // it goes in after the texts before it, or at the agent's next wait.
      const drawn = targetsNow.current.find((x) => x.terminal === terminal)
      const held = drawn && heldByPerson(drawn) ? drawn.why : null
      const ahead = queue?.findIndex((q) => q.send === got.send) ?? -1
      if (held === 'waitingForDraft') toast(`Waiting for your draft in ${p.title}: the text goes in once you send it or clear it`)
      else if (held === 'waitingForTurn') toast(`Waiting for your turn in ${p.title}: the text goes in once the turn you started has ended`)
      else if (ahead === 1) toast(`Queued for ${p.title} behind another text: it goes in after that one`)
      else if (ahead > 1) toast(`Queued for ${p.title} behind ${ahead} other texts: it goes in after them`)
      else toast(`Queued for ${p.title}: it goes in once the agent waits`)
    } catch (e) {
      pressed.current.delete(got.send)
      void session.call('agents.cancel', { send: got.send }).catch(() => {})
      closeOpened(p.opened)
      toast(p.opened !== null ? `Not sent to ${p.title}: ${why(e)}. The new tab is closed again.` : `Not sent: ${why(e)}`, { error: true })
    }
  }

  /** A page's ask: only its text and agent reach `ask`, so a page cannot pass for the person's own click. */
  const pageAsk: AskSend = (placement, plugin, r, signal) =>
    ask(placement, plugin, { ...(r.text !== undefined ? { text: r.text } : {}), ...(r.typed !== undefined ? { typed: r.typed } : {}), ...(r.to !== undefined ? { to: r.to } : {}) }, signal)

  const split: SplitSend | null = off
    ? null
    : { targets, kinds, press, last: () => lastTo.current, sentTo: (terminal) => void (lastTo.current = terminal), openTab, pick: (placement, plugin, dflt) => void ask(placement, plugin, { dflt, own: true }) }

  const onClose = () => {
    const a = now.current
    if (a && !a.sent) drop(a, { code: 'cancelled' })
    setAsking(null)
  }

  const place = (el: HTMLElement) => {
    const a = now.current
    const frame = a ? document.querySelector(`.vframe[data-placement="${a.placement}"]`) : null
    if (!frame) return
    const m = el.getBoundingClientRect()
    // Opened from the view's ▾: under it, right edges in line, as a menu opens from its button.
    const more = a?.fromButton ? document.querySelector(`.splitb[data-placement="${a.placement}"] .more`) : null
    if (more) {
      const b = more.getBoundingClientRect()
      const left = Math.max(8, Math.min(b.right - m.width, innerWidth - m.width - 8))
      const top = Math.max(8, Math.min(b.bottom + 4, innerHeight - m.height - 8))
      Object.assign(el.style, { position: 'fixed', inset: 'auto', left: `${left}px`, top: `${top}px` })
      return
    }
    // A page's ask: beside the asking view, to its left when the view is narrow (a panel), else over its top.
    const r = frame.getBoundingClientRect()
    const left = r.width < m.width + 24 ? Math.max(8, r.left - m.width - 8) : r.left + 12
    const top = Math.max(8, Math.min(r.top + 36, innerHeight - m.height - 8))
    Object.assign(el.style, { position: 'fixed', inset: 'auto', left: `${left}px`, top: `${top}px` })
  }

  return (
    <SendToAgent.Provider value={off ? null : pageAsk}>
      <SendSplit.Provider value={split}>{children}</SendSplit.Provider>
      {asking ? within(
        overlay,
        <Panel
          key={asking.key}
          plugin={asking.plugin}
          project={project?.name ?? ''}
          text={asking.text}
          typed={asking.typed}
          targets={targets}
          preselect={asking.preselect}
          sent={asking.sent}
          outcome={asking.outcome}
          {...(start ? { startLabel: start.label, onStart: () => (onClose(), start.run()) } : {})}
          onSend={(terminal) => onSend(asking, terminal)}
          kinds={kinds}
          dflt={asking.dflt}
          none={asking.none}
          onSendNew={(to) => onSendNew(asking, to)}
          onClose={onClose}
          onDontSend={() => {
            const a = now.current
            if (a?.send) void session.call('agents.cancel', { send: a.send }).catch((e: unknown) => toast(why(e), { error: true }))
          }}
          place={place}
          away={away}
        />,
      ) : null}
    </SendToAgent.Provider>
  )
}
