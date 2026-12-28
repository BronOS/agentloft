// "Send to agent": what core shows when a plugin's view asks to send a text. The person picks one of this project's
// agents and presses Send; nothing goes before that. Send is armed only after a second, and Enter or Space never send
// before then or by a held key, so a key meant for something else cannot send. The panel takes no focus when it
// opens: the person reaches it with Tab or the pointer. After Send it tells what happened to the text, once.

import type { DropReason, SendRefusal, SendTo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AgentMark, Icon, Status, type StatusName } from '../ui/kit.tsx'
import { STATUS_WORDS } from './status.ts'
import './agents.css'

/** An agent tab the text can go to. */
export interface SendTarget {
  terminal: number
  title: string
  mark: string
  model?: string | null
  status: StatusName
  /** What the tab says holds its texts (`waitingForDraft`: the person's own typing; `waitingForTurn`: the turn they just started). */
  why?: string | null
}

/** Two tabs of one name (two Codex tabs, say) get a number each, in the order they opened; null for a name alone. */
export function nthOf(targets: readonly SendTarget[], x: SendTarget): number | null {
  const same = targets.filter((y) => y.title === x.title)
  return same.length > 1 ? same.filter((y) => y.terminal <= x.terminal).length : null
}

/** A tab as the picker names it, its number included, for every word that says where a text goes. */
export function nameOf(targets: readonly SendTarget[], x: SendTarget): string {
  const n = nthOf(targets, x)
  return n === null ? x.title : `${x.title} ${n}`
}

/** An agent a new tab can start for the text, with its models ("Default" first). */
export interface SendKind {
  agent: string
  label: string
  mark: string
  models: readonly { id: string; label: string }[]
}

/** A new tab to send to: its agent, and a model only when one other than the default is chosen. */
export type NewTab = { agent: string; model?: string }

/** What became of a sent text, as the daemon tells it. Reasons are open: one this window does not know still reads. */
export type SendOutcome =
  | { kind: 'waiting' }
  | { kind: 'delivered'; at: Date }
  | { kind: 'dropped'; reason: string }
  | { kind: 'refused'; reason: string }

/** How long Send stays unarmed after the panel opens. */
export const ARM_MS = 1000

/** An agent that has ended, or whose plugin cannot say what it does, cannot take a text. */
export const canTake = (s: StatusName): boolean => s !== 'exited' && s !== 'unknown'

/** When a text would reach each agent, in a few words. */
const WHEN: Readonly<Record<StatusName, string>> = {
  waiting: 'waiting: goes in now',
  busy: 'working: it waits',
  'needs-you': 'needs you: it waits',
  starting: 'starting: it waits',
  exited: 'exited',
  unknown: 'its plugin is not running',
}

/** The agents in the order the panel lists them: those that can take the text first, the preselected one first. */
export function orderTargets(targets: readonly SendTarget[], preselect: number | null | undefined): SendTarget[] {
  const rank = (x: SendTarget) => (canTake(x.status) ? 0 : 2) + (x.terminal === preselect ? 0 : 1)
  return targets.map((x, i) => ({ x, i })).toSorted((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map(({ x }) => x)
}

/** Every reason the daemon names has words here: a reason added or renamed there fails to compile. */
const DROPS = { closed: 1, cleared: 1, cancelled: 1, adapterOff: 1, senderGone: 1 } as const satisfies Record<DropReason, 1>
const REFUSALS = { prefix: 1, control: 1, limited: 1, notAnAgent: 1 } as const satisfies Record<SendRefusal, 1>
void DROPS
void REFUSALS

/** Whether the person holds the tab's texts: their draft, or the turn they just started. */
export const heldByPerson = (t: SendTarget): boolean => t.why === 'waitingForDraft' || t.why === 'waitingForTurn'

/** Why a sent text waits, from what the tab says now: the person's draft or turn, an answer it needs, or its turn. */
function heldWords(now: SendTarget, T: string, plugin: string): { head: string; why: string } {
  const close = `You can close this: ${plugin} hears what happens.`
  if (now.why === 'waitingForDraft')
    return { head: `Waiting for your draft in ${T}`, why: `You typed in ${T} and have not sent it. The text goes in once you send it or clear it (Enter or Ctrl-C). ${close}` }
  if (now.why === 'waitingForTurn')
    return { head: `Waiting for your turn in ${T}`, why: `You just sent ${T} something. The text goes in once the turn it starts has ended. ${close}` }
  const state = now.status === 'needs-you' ? 'waiting for an answer from you' : now.status === 'waiting' ? 'about to take it' : 'working'
  return { head: `Waiting: ${T} is ${state}`, why: `The text goes in when ${T} waits for you, never into your typing. ${close}` }
}

export function dropWords(reason: string, title: string): string {
  switch (reason as DropReason) {
    case 'closed':
      return `${title} closed before it was waiting.`
    case 'cleared':
      return 'You chose Don’t send them.'
    case 'cancelled':
      return 'You chose Don’t send.'
    case 'adapterOff':
      return `The plugin of ${title} was turned off here.`
    case 'senderGone':
      return 'The plugin that asked was turned off.'
    default:
      return 'It was not sent.'
  }
}

export function refuseWords(reason: string, text: string, title: string): { head: string; why: string } {
  switch (reason as SendRefusal) {
    case 'prefix': {
      const first = [...text.trimStart()][0] ?? ''
      return { head: `Refused: the text starts with “${first}”`, why: `${title} would run it as a command, so agentloft does not send it.` }
    }
    case 'control':
      return { head: 'Refused: the text holds control characters', why: `${title} would read them as keys, so agentloft does not send it.` }
    case 'limited':
      return { head: 'Refused: too much at once', why: `The text is too long, or too many texts wait for ${title} already.` }
    case 'notAnAgent':
      return { head: 'Refused: not an agent here', why: `${title} is no agent agentloft can send to.` }
    default:
      return { head: 'Refused', why: 'agentloft did not send it.' }
  }
}

/** A time as the system writes it (12- or 24-hour), the same options as the reply page and the about line. */
const clock = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

export interface SendPanelProps {
  /** The plugin whose view asks, or what else the text is from. */
  plugin: string
  /** Said over the text in place of the plugin's asking: the person asked themselves. */
  own?: string
  project: string
  /** The text, read only; null while the plugin's backend is asked for it. */
  text: string | null
  /** A line typed after the text, before its Enter, as the person's own words: shown, never edited. */
  typed?: string | null
  targets: readonly SendTarget[]
  /** The page's `to`, or the agent this window sent to last: only a preselection the person can change. */
  preselect?: number | null
  /** The agent as it was when Send was pressed: its outcome still reads after its tab has gone. */
  sent?: SendTarget | null
  outcome: SendOutcome | null
  /** "Start Claude Code": the default entry, offered when no agent is here. */
  startLabel?: string | null
  onStart?: () => void
  onSend: (terminal: number) => void
  /** Agents a new tab can start for the text: rows after the open tabs. */
  kinds?: readonly SendKind[]
  /** The view's own default: its tab, or a new tab; checked for the person and marked with a chip. */
  dflt?: SendTo | null
  /** Check nothing for the person (the view's default tab is gone): Send waits for their pick. */
  none?: boolean
  onSendNew?: (to: NewTab) => void
  /** Cancel, ✕ or Esc before Send; Close after it. */
  onClose: () => void
  onDontSend: () => void
  /** Places the shown popover beside the asking view. */
  place?: (el: HTMLElement) => void
  /** The asking view is out of sight (another tab is shown): the popover hides with it, keeping its state. */
  away?: boolean
}

export function SendPanel(p: SendPanelProps): ReactNode {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const shown = useRef(false)
  // Shown as a manual popover: in the top layer, but a click elsewhere or a key in the terminal never closes it, so
  // every close goes through Cancel, ✕, Esc or Close and the page hears once. Showing it does not move the focus: a
  // browser focuses a shown dialog's first control, so the focus goes back to where it was, or nowhere.
  const place = p.place
  const away = !!p.away
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (away) {
      if (shown.current && typeof el.hidePopover === 'function') el.hidePopover()
      shown.current = false
      return
    }
    if (!shown.current && typeof el.showPopover === 'function') {
      const before = document.activeElement
      el.showPopover()
      const now = document.activeElement
      if (now instanceof HTMLElement && el.contains(now)) {
        if (before instanceof HTMLElement && before !== document.body && !el.contains(before)) before.focus({ preventScroll: true })
        else now.blur()
      }
    }
    shown.current = true
    place?.(el)
  }, [place, away])
  const ordered = orderTargets(p.targets, p.preselect)
  const kinds = p.kinds ?? []
  const dfltNew = p.dflt && 'newTab' in p.dflt ? p.dflt.newTab : null
  const dfltTab = p.dflt && 'terminal' in p.dflt ? p.dflt.terminal : null
  // Rows by key: `tab:<terminal>` for an open agent tab, `new:<agent>` for a new tab.
  // Send goes only to the row the person sees checked: the view's default, else the first agent that can take the
  // text, fixed as the pick once shown, or the one they pick. It never moves to another on its own: when that one
  // exits or its plugin stops, nothing is checked and Send waits for the person's next pick.
  const [picked, setPicked] = useState<string | null>(null)
  /** The row checked for the person, not by them; a new one arms Send again. */
  const [given, setGiven] = useState<string | null>(null)
  const firstTab = ordered.find((x) => canTake(x.status))?.terminal
  // The view's own tab is open but cannot take a text: no other agent is checked in its place.
  const dfltStuck = dfltTab === null ? null : (ordered.find((x) => x.terminal === dfltTab && !canTake(x.status)) ?? null)
  const first = p.none || dfltStuck
    ? null
    : dfltNew && kinds.some((k) => k.agent === dfltNew.agent)
      ? `new:${dfltNew.agent}`
      : firstTab !== undefined
        ? `tab:${firstTab}`
        : null
  // Fixed while drawing, so the row drawn checked is the pick from the first frame on.
  if (picked === null && first !== null) {
    setPicked(first)
    setGiven(first)
  }
  const [models, setModels] = useState<Record<string, string>>(() => (dfltNew?.model ? { [dfltNew.agent]: dfltNew.model } : {}))
  const key = picked ?? first
  const keyTab = key?.startsWith('tab:') ? Number(key.slice(4)) : null
  const chosenKind = key?.startsWith('new:') ? (kinds.find((k) => `new:${k.agent}` === key) ?? null) : null
  const chosenTab = keyTab === null ? null : (ordered.find((x) => x.terminal === keyTab && canTake(x.status)) ?? null)
  const chosen = chosenTab ?? chosenKind
  /** The agent that was checked and can no longer take the text. */
  const gone = chosen ? null : (ordered.find((x) => x.terminal === keyTab) ?? null)
  const sendWords = chosenTab ? `Send to ${nameOf(p.targets, chosenTab)}` : chosenKind ? `Send to a new ${chosenKind.label} tab` : 'Send'
  const send = () => {
    if (chosenTab) p.onSend(chosenTab.terminal)
    else if (chosenKind) {
      const model = models[chosenKind.agent]
      p.onSendNew?.({ agent: chosenKind.agent, ...(model && model !== 'default' ? { model } : {}) })
    }
  }
  // The second starts when the text is shown, so a text that comes late cannot be sent the moment it appears, and
  // again when a row is checked for the person, so a click meant for something else never sends to it. Armed for
  // one text and that row: a new text starts its own second. The person's own pick needs no second.
  const arming = p.text === null ? null : `${given ?? ''} ${p.text}`
  const [armedFor, setArmedFor] = useState<string | null>(null)
  useEffect(() => {
    if (arming === null) return
    const timer = setTimeout(() => setArmedFor(arming), ARM_MS)
    return () => clearTimeout(timer)
  }, [arming])
  const ready = arming !== null && armedFor === arming && chosen !== null

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      p.onClose()
    }
  }
  const sendKeys = (e: KeyboardEvent) => {
    if ((e.key === 'Enter' || e.key === ' ') && (e.repeat || !ready)) e.preventDefault()
  }

  const head = (sub: string) => (
    <div className="sp-head">
      <div className="sp-h">
        <h2 id={`${id}-t`}>Send to an agent</h2>
        <p id={`${id}-d`}>{sub}</p>
      </div>
      <button type="button" className="al-ghost al-icon" aria-label="Cancel: send nothing" title="Send nothing (Esc)" onClick={p.onClose}>
        <Icon name="close" />
      </button>
    </div>
  )
  const text = (
    <>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long text scrolls, and the keyboard must reach it */}
      <section className="sp-text" tabIndex={0} aria-label={`The text from ${p.plugin}`}>
        {p.text ?? <span className="sp-wait">Asking {p.plugin} for the text…</span>}
      </section>
      {p.text !== null && p.typed ? (
        <div className="sp-typed">
          <span className="cap">Typed after it, as your own words:</span> <q aria-label="Typed after the text">{p.typed}</q>
        </div>
      ) : null}
      {p.text !== null ? <div className="sp-meta">From {p.plugin} · {p.text.length} characters, pasted</div> : null}
    </>
  )

  const nth = (x: SendTarget): number | null => nthOf(p.targets, x)
  const tabRows = ordered.map((x) => (
    <label key={`tab:${x.terminal}`} className="sp-row">
      <input type="radio" name={`${id}-to`} value={`tab:${x.terminal}`} checked={x.terminal === chosenTab?.terminal} disabled={!canTake(x.status)} onChange={() => setPicked(`tab:${x.terminal}`)} />
      <Status st={x.status} label={STATUS_WORDS[x.status]} />
      <AgentMark glyph={x.mark} />
      <span className="t">
        {x.title}
        {nth(x) === null ? null : <span className="n"> {nth(x)}</span>}
        {x.model ? <span className="m"> {x.model}</span> : null}
      </span>
      <span className="w">{x.terminal === dfltTab ? <span className="al-chip sp-dflt">this view’s tab</span> : WHEN[x.status]}</span>
    </label>
  ))
  const newRows = kinds.map((k) => (
    <label key={`new:${k.agent}`} className="sp-row">
      <input type="radio" name={`${id}-to`} value={`new:${k.agent}`} checked={k === chosenKind} onChange={() => setPicked(`new:${k.agent}`)} />
      <span className="plus" aria-hidden="true">
        <Icon name="plus" />
      </span>
      <AgentMark glyph={k.mark} />
      <span className="t">New {k.label} tab</span>
      <span className="w">
        {dfltNew?.agent === k.agent ? <span className="al-chip sp-dflt">default</span> : null}
        {k === chosenKind ? (
          <select aria-label={`${k.label} model`} value={models[k.agent] ?? 'default'} onChange={(e) => setModels((m) => ({ ...m, [k.agent]: e.target.value }))}>
            {k.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id === 'default' ? 'Default model' : m.label}
              </option>
            ))}
          </select>
        ) : null}
      </span>
    </label>
  ))
  const tabCap = ordered.length ? (
    <div key="tc" className="sp-cap">
      {dfltNew ? 'Or an open tab' : `Open in ${p.project}`}
    </div>
  ) : null
  const newCap = kinds.length ? (
    <div key="nc" className="sp-cap">
      {dfltNew || !ordered.length ? `New tab in ${p.project}` : 'Or a new tab'}
    </div>
  ) : null

  let body: ReactNode
  if (p.outcome && p.sent) {
    const T = nameOf(p.targets, p.sent)
    const now = p.targets.find((x) => x.terminal === p.sent!.terminal) ?? p.sent
    const o = p.outcome
    const out =
      o.kind === 'waiting'
        ? { mark: <Status st={now.status} label={STATUS_WORDS[now.status]} />, ...heldWords(now, T, p.plugin) }
        : o.kind === 'delivered'
          ? { mark: <span className="ok"><Icon name="check" /></span>, head: `Delivered to ${T} at ${clock(o.at)}`, why: `${p.plugin} was told.` }
          : o.kind === 'dropped'
            ? { mark: <Icon name="close" />, head: 'Dropped: not sent', why: `${dropWords(o.reason, T)} ${p.plugin} was told.` }
            : (() => {
                const r = refuseWords(o.reason, p.text ?? '', T)
                return { mark: <span className="bad"><Icon name="warn" /></span>, head: r.head, why: `${r.why} ${p.plugin} was told.` }
              })()
    body = (
      <>
        {head(`From ${p.plugin}, to ${T}.`)}
        {text}
        <output className="sp-out">
          <b>
            {out.mark}
            {out.head}
          </b>
          <p>{out.why}</p>
        </output>
        <div className="sp-foot">
          {o.kind === 'waiting' ? (
            <button type="button" onClick={p.onDontSend}>
              Don’t send
            </button>
          ) : null}
          <button type="button" className="al-primary" onClick={p.onClose}>
            Close
          </button>
        </div>
      </>
    )
  } else if (!p.targets.length && !kinds.length) {
    body = (
      <>
        {head(p.own ?? `${p.plugin} asks to send a text.`)}
        {text}
        <div className="sp-out">
          <b>No agent in {p.project} to send it to</b>
          <p>Start one, then send from {p.plugin} again.</p>
        </div>
        <div className="sp-foot">
          <button type="button" onClick={p.onClose}>
            Cancel
          </button>
          {p.startLabel && p.onStart ? (
            <button type="button" className="al-primary" onClick={p.onStart}>
              {p.startLabel}
            </button>
          ) : null}
        </div>
      </>
    )
  } else {
    body = (
      <>
        {head(`${p.own ?? `${p.plugin} asks to send this text.`} Nothing goes until you press Send.`)}
        {text}
        <fieldset className="sp-to">
          {/* The groups' own headings show; the list's name stays for screen readers, not as a second heading. */}
          <legend className={tabCap || newCap ? 'al-sr' : undefined}>To an agent in {p.project}</legend>
          <div className="sp-list">{dfltNew ? [newCap, newRows, tabCap, tabRows] : [tabCap, tabRows, newCap, newRows]}</div>
        </fieldset>
        {chosen ? null : (
          <p id={`${id}-pick`} className="al-help sp-pick">
            {gone
              ? `${nameOf(p.targets, gone)} can no longer take it. Pick an agent to send to.`
              : dfltStuck
                ? `${nameOf(p.targets, dfltStuck)} can’t take a text now. Pick an agent to send to.`
                : p.none
                ? 'This view’s tab is closed. Pick an agent to send to.'
                : !p.targets.length
                  ? `No agent tab is open in ${p.project}: start one with a new tab.`
                  : 'No agent here can take it now. Pick an agent to send to.'}
          </p>
        )}
        <div className="sp-foot">
          <button type="button" onClick={p.onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`al-primary sp-send${ready ? '' : ' arming'}`}
            aria-disabled={ready ? undefined : true}
            // Why Send does nothing, where it is visible and read with the button, not only in a tooltip.
            aria-describedby={chosen ? undefined : `${id}-pick`}
            title={ready ? undefined : chosen ? 'Ready in a second' : 'Pick an agent to send to'}
            onKeyDown={sendKeys}
            onClick={() => ready && send()}
          >
            <Icon name="send" />
            {sendWords}
          </button>
        </div>
      </>
    )
  }
  return (
    // A dialog that is not modal: the person keeps working in the window while it is open.
    <dialog ref={ref} popover="manual" className="sendpop" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`} onKeyDown={onKey}>
      {body}
    </dialog>
  )
}
