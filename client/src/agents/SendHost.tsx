// The main window's "Send to agent": a page's ask opens one popover beside its view; the person picks an agent of
// this project and presses Send. The page hears that the text was sent, or that it was not (cancelled, limited); what
// became of it after Send comes from the daemon on this connection and is shown in the popover, once. A reload drops
// the popover, not the send: the daemon keeps it and tells the plugin.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { PluginErrorCode, ProjectInfo, SendTo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { HereContext, useApp, why } from '../context.ts'
import { hideOverlays } from '../main/Overlays.tsx'
import { toast } from '../ui/toast.tsx'
import { Opens } from './opens.ts'
import { viewportHint } from '../terminal/TerminalView.tsx'
import { dropWords, heldByPerson, refuseWords, SendPanel, type NewTab, type SendKind, type SendOutcome, type SendTarget } from './SendPanel.tsx'
import { statusFromWire } from './status.ts'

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

export type AskSend = (placement: number, plugin: string, ask: { text?: string; to?: number }) => Promise<SendAnswer>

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
}

/** Null where there is no popover (a guest's window, Settings). */
export const SendSplit = createContext<SplitSend | null>(null)

interface Asking {
  key: number
  placement: number
  plugin: string
  text: string | null
  /** The send's id: minted by `agents.sendText` for the plugin's text, else given by `agents.send`. */
  send: string | null
  preselect: number | null
  /** The view's own default, for the picker opened from its button. */
  dflt: SendTo | null
  /** Its default tab is gone: nothing is checked for the person. */
  none: boolean
  sent: SendTarget | null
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

const outcomeOf = (d: { outcome: string; reason?: string }): SendOutcome =>
  d.outcome === 'delivered' ? { kind: 'delivered', at: new Date() } : d.outcome === 'refused' ? { kind: 'refused', reason: d.reason ?? '' } : { kind: 'dropped', reason: d.reason ?? '' }

/** Whether a text sent to this tab goes in at once: its agent waits, and nothing of the person's holds it. */
const atOnce = (t: SendTarget): boolean => t.status === 'waiting' && !heldByPerson(t)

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
   * A send core made from a view in an overlay was delivered: the overlay closes and the agent's tab is shown, as the
   * person's work there is done. Else nothing changes. Only for a send its agent took at once (see `atOnce`): one that
   * waited behind a working agent or the person's draft is delivered later, when they may be doing something else.
   */
  const leave = (placement: number, terminal: number): boolean => {
    if (!document.querySelector(`.vframe[data-placement="${placement}"]`)?.closest('dialog.ovl')) return false
    hideOverlays()
    if (project) here?.pick(project.id, terminal)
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
  const pressed = useRef(new Map<string, { title: string; text: string; told: boolean; placement: number; atOnce: boolean }>())
  /** The agent this window sent to last: the next ask preselects it. */
  const lastTo = useRef<number | null>(null)

  const targets: SendTarget[] = useMemo(
    () =>
      tabs
        .filter((t) => t.agent && (t.state.kind === 'running' || t.state.kind === 'resuming'))
        .map((t) => ({ terminal: t.terminal, title: t.title, mark: t.agent!.mark, model: t.agent!.model ?? null, status: statusFromWire(t.agent!.status), why: t.agent!.why ?? null })),
    [tabs],
  )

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
              if (o.kind === 'delivered') {
                toast(`Delivered to ${p.title}`)
                if (p.atOnce) leaveNow.current(p.placement, d.terminal)
              } else if (o.kind === 'refused') {
                const w = refuseWords(o.reason, p.text, p.title)
                toast(`${w.head}. ${w.why}`, { error: true })
              } else if (o.kind === 'dropped') toast(`Not sent: ${dropWords(o.reason, p.title)}`, { error: true })
              return
            }
            if (a?.send === d.send && a.sent && d.outcome === 'delivered' && atOnce(a.sent) && leaveNow.current(a.placement, d.terminal)) {
              toast(`Delivered to ${a.sent.title}`)
              now.current = null
              setAsking(null)
            } else if (a?.send === d.send && a.sent) setAsking((x) => (x && x.key === a.key ? { ...x, outcome: outcomeOf(d) } : x))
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

  const ask = (placement: number, plugin: string, req: { text?: string; to?: number; dflt?: SendTo; own?: boolean }): Promise<SendAnswer> => {
    // A page's asks are limited; the person's own click on a view's button is not.
    if (!req.own && !opens.take(placement, Date.now())) return Promise.resolve({ code: 'limited' })
    const before = now.current
    if (before && !before.sent) drop(before, { code: 'cancelled' })
    const key = ++keys.current
    return new Promise<SendAnswer>((settle) => {
      const dfltTab = req.dflt && 'terminal' in req.dflt ? req.dflt.terminal : undefined
      const none = dfltTab !== undefined && valid(dfltTab) === null
      const preselect = req.dflt ? valid(dfltTab) : (valid(req.to) ?? valid(lastTo.current ?? undefined))
      const a: Asking = { key, placement, plugin, text: req.text ?? null, send: null, preselect, dflt: req.dflt ?? null, none, sent: null, outcome: null, settle }
      now.current = a
      setAsking(a)
      if (req.text !== undefined) return
      session.call('agents.sendText', { placement }).then(
        (r) => {
          // The ask ended while the backend gave its text: the minted send is nobody's.
          if (now.current?.key !== key) void session.call('agents.cancel', { send: r.send }).catch(() => {})
          else update(key, (x) => ({ ...x, text: r.text, send: r.send }))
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
    const sent = { ...a, sent: target }
    now.current = sent
    setAsking(sent)
    session.call('agents.send', { terminal, text: a.text, placement: a.placement, ...(a.send ? { send: a.send } : {}) }).then(
      (r) => {
        a.settle?.(null)
        // The id is the ask's at once: its outcome may come before the popover draws again.
        if (now.current?.key === a.key) now.current = { ...now.current, send: r.send }
        const got = early.current.get(r.send)
        early.current.delete(r.send)
        if (got?.kind === 'delivered' && atOnce(target) && leave(a.placement, terminal)) {
          toast(`Delivered to ${target.title}`)
          now.current = null
          return setAsking(null)
        }
        update(a.key, (x) => ({ ...x, send: r.send, settle: null, outcome: x.outcome ?? got ?? { kind: 'waiting' } }))
      },
      (e: unknown) => {
        a.settle?.(failure(e, 'refused'))
        toast(`Not sent: ${why(e)}`, { error: true })
        setAsking((x) => (x?.key === a.key ? null : x))
      },
    )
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
    const sent = { ...a, sent: target }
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
      session.call('agents.send', { terminal, text: a.text!, placement: a.placement, ...(a.send ? { send: a.send } : {}) }).then(
        (r) => {
          a.settle?.(null)
          if (now.current?.key === a.key) now.current = { ...now.current, send: r.send }
          const got = early.current.get(r.send)
          early.current.delete(r.send)
          if (got?.kind === 'delivered' && atOnce(target) && leave(a.placement, terminal)) {
            toast(`Delivered to ${target.title}`)
            now.current = null
            return setAsking(null)
          }
          update(a.key, (x) => ({ ...x, send: r.send, settle: null, outcome: x.outcome ?? got ?? { kind: 'waiting' } }))
        },
        (e: unknown) => {
          a.settle?.(failure(e, 'refused'))
          if (a.send) void session.call('agents.cancel', { send: a.send }).catch(() => {})
          toast(`Not sent to ${target.title}: ${why(e)}`, { error: true })
          setAsking((x) => (x?.key === a.key ? null : x))
        },
      )
    }, fail)
  }

  const press = async (placement: number, plugin: string, to: SendTo) => {
    const tab = 'terminal' in to ? targets.find((x) => x.terminal === to.terminal) : undefined
    if ('terminal' in to && !tab) return void toast('Not sent: the tab is closed.', { error: true })
    let got: { text: string; send: string }
    try {
      got = await session.call('agents.sendText', { placement })
    } catch (e) {
      toast(`${plugin}: ${why(e)}`, { error: true })
      return
    }
    const p = { title: '', text: got.text, told: false, placement, atOnce: false }
    let opened = false
    try {
      let terminal: number
      let waiting = false
      let held: SendTarget['why'] = null
      if (tab) {
        terminal = tab.terminal
        p.title = tab.title
        // The person's draft, or the turn they just started, holds the text until it is sent or cleared, or ends.
        held = tab.status === 'waiting' && heldByPerson(tab) ? tab.why : null
        waiting = tab.status === 'waiting'
        p.atOnce = atOnce(tab)
      } else if ('newTab' in to) {
        const n = to.newTab
        p.title = `the new ${label(n.agent)} tab`
        terminal = await openTab({ agent: n.agent, ...(n.model && n.model !== 'default' ? { model: n.model } : {}) })
        opened = true
      } else return

      keepEarly(pressed.current, got.send, p)
      await session.call('agents.send', { terminal, text: got.text, placement, send: got.send })
      const early1 = early.current.get(got.send)
      if (early1 && !p.told) {
        early.current.delete(got.send)
        pressed.current.delete(got.send)
        if (early1.kind === 'delivered') {
          toast(`Delivered to ${p.title}`)
          if (p.atOnce) leave(placement, terminal)
        } else toast(`Not sent to ${p.title}`, { error: true })
      } else if (!p.told) {
        // A waiting tab says its outcome soon; the person's draft or turn holds the text; the rest queue it.
        if (held === 'waitingForDraft') toast(`Waiting for your draft in ${p.title}: the text goes in once you send it or clear it`)
        else if (held === 'waitingForTurn') toast(`Waiting for your turn in ${p.title}: the text goes in once the turn you started has ended`)
        else if (!waiting) toast(`Queued for ${p.title}: it goes in once the agent waits`)
      }
    } catch (e) {
      pressed.current.delete(got.send)
      void session.call('agents.cancel', { send: got.send }).catch(() => {})
      toast(opened ? `Not sent to ${p.title}: ${why(e)}` : `Not sent: ${why(e)}`, { error: true })
    }
  }

  /** A page's ask: only its text and agent reach `ask`, so a page cannot pass for the person's own click. */
  const pageAsk: AskSend = (placement, plugin, r) => ask(placement, plugin, { ...(r.text !== undefined ? { text: r.text } : {}), ...(r.to !== undefined ? { to: r.to } : {}) })

  const split: SplitSend | null = off
    ? null
    : { targets, kinds, press, pick: (placement, plugin, dflt) => void ask(placement, plugin, { dflt, own: true }) }

  const onClose = () => {
    const a = now.current
    if (a && !a.sent) drop(a, { code: 'cancelled' })
    setAsking(null)
  }

  const place = (el: HTMLElement) => {
    const a = now.current
    const frame = a ? document.querySelector(`.vframe[data-placement="${a.placement}"]`) : null
    if (!frame) return
    // Beside the asking view: to its left when the view is narrow (a panel), else over its top.
    const r = frame.getBoundingClientRect()
    const m = el.getBoundingClientRect()
    const left = r.width < m.width + 24 ? Math.max(8, r.left - m.width - 8) : r.left + 12
    const top = Math.max(8, Math.min(r.top + 36, innerHeight - m.height - 8))
    Object.assign(el.style, { position: 'fixed', inset: 'auto', left: `${left}px`, top: `${top}px` })
  }

  return (
    <SendToAgent.Provider value={off ? null : pageAsk}>
      <SendSplit.Provider value={split}>{children}</SendSplit.Provider>
      {asking ? within(
        overlay,
        <SendPanel
          key={asking.key}
          plugin={asking.plugin}
          project={project?.name ?? ''}
          text={asking.text}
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
