// The main window's "Send to agent": a page's ask opens one popover beside its view; the person picks an agent of
// this project and presses Send. The page hears that the text was sent, or that it was not (cancelled, limited); what
// became of it after Send comes from the daemon on this connection and is shown in the popover, once. A reload drops
// the popover, not the send: the daemon keeps it and tells the plugin.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { PluginErrorCode, ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp, why } from '../context.ts'
import { toast } from '../ui/toast.tsx'
import { Opens } from './opens.ts'
import { SendPanel, type SendOutcome, type SendTarget } from './SendPanel.tsx'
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

interface Asking {
  key: number
  placement: number
  plugin: string
  text: string | null
  /** The send's id: minted by `agents.sendText` for the plugin's text, else given by `agents.send`. */
  send: string | null
  preselect: number | null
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

export function SendHost({
  project,
  tabs,
  start,
  off = false,
  children,
}: {
  project: ProjectInfo | null
  tabs: readonly TabInfo[]
  /** The New tab menu's first agent entry, offered when no agent is here. */
  start?: { label: string; run: () => void } | null
  /** A guest's window: no popover, and a page's ask is refused there. */
  off?: boolean
  children: ReactNode
}): ReactNode {
  const { session } = useApp()
  const [asking, setAsking] = useState<Asking | null>(null)
  // The ask as the handlers read it: set by them at once, and kept in step with each render.
  const now = useRef<Asking | null>(null)
  useLayoutEffect(() => {
    now.current = asking
  })
  const [opens] = useState(() => new Opens())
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
            if (a?.send === d.send && a.sent) setAsking((x) => (x && x.key === a.key ? { ...x, outcome: outcomeOf(d) } : x))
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

  const ask: AskSend = (placement, plugin, req) => {
    if (!opens.take(placement, Date.now())) return Promise.resolve({ code: 'limited' })
    const before = now.current
    if (before && !before.sent) drop(before, { code: 'cancelled' })
    const key = ++keys.current
    return new Promise<SendAnswer>((settle) => {
      const a: Asking = { key, placement, plugin, text: req.text ?? null, send: null, preselect: valid(req.to) ?? valid(lastTo.current ?? undefined), sent: null, outcome: null, settle }
      now.current = a
      setAsking(a)
      if (req.text !== undefined) return
      session.call('agents.sendText', { placement }).then(
        (r) => update(key, (x) => ({ ...x, text: r.text, send: r.send })),
        (e: unknown) => {
          settle(failure(e, 'unavailable'))
          toast(`${plugin} gave no text: ${why(e)}`, { error: true })
          setAsking((x) => (x?.key === key ? null : x))
        },
      )
    })
  }

  const onSend = (terminal: number) => {
    const a = now.current
    const target = targets.find((x) => x.terminal === terminal)
    if (!a || a.text === null || !target) return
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
        update(a.key, (x) => ({ ...x, send: r.send, settle: null, outcome: x.outcome ?? got ?? { kind: 'waiting' } }))
      },
      (e: unknown) => {
        a.settle?.(failure(e, 'refused'))
        toast(`Not sent: ${why(e)}`, { error: true })
        setAsking((x) => (x?.key === a.key ? null : x))
      },
    )
  }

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
    <SendToAgent.Provider value={off ? null : ask}>
      {children}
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
          onSend={onSend}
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
