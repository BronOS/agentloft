// The small pieces every screen uses, ported from the mock-ups' kit: icons, status and kind marks, notices.

import { useEffect, useState, type ReactNode } from 'react'
import { ICONS, type IconName } from './icons.ts'

export function Icon({ name, label }: { name: IconName; label?: string }) {
  return (
    <svg className="al-i" viewBox="0 0 24 24" {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
      <path d={ICONS[name]} />
    </svg>
  )
}

export type StatusName = 'waiting' | 'busy' | 'needs-you' | 'exited' | 'starting' | 'unknown'

export function Status({ st, label }: { st: StatusName; label: string }) {
  // A shape drawn by al.css, named for assistive tech; there is no image file to put in an <img>.
  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
  return <span className="al-st" data-st={st} role="img" aria-label={label} title={label} />
}

const KIND_GLYPH = { shell: '$', command: '▸', line: '▸', agent: '▸' } as const

/** The kind mark: shell or command. Core never names an agent, so `claude` is a command like any other. */
export function KindMark({ kind }: { kind: 'shell' | 'command' | 'line' | 'agent' }) {
  return (
    <span className="al-am" data-kind={kind} aria-hidden="true">
      {KIND_GLYPH[kind]}
    </span>
  )
}

/** An agent's mark: a letter, as the mock-ups draw an adapter's icon. */
export function AgentMark({ glyph }: { glyph: string }) {
  return (
    <span className="al-am" data-kind="agent" aria-hidden="true">
      {glyph}
    </span>
  )
}

export type Tone = 'info' | 'warn' | 'error' | 'ok' | 'off'
const TONE_ICON: Record<Tone, IconName> = { warn: 'warn', error: 'warn', ok: 'check', off: 'power', info: 'info' }

export interface NoticeAction {
  label: string
  onClick: () => void
  primary?: boolean
  ghost?: boolean
}

/** What happened, why, and the way out. */
export function Notice({
  tone = 'info',
  icon,
  title,
  children,
  actions = [],
  quiet = false,
}: {
  tone?: Tone
  icon?: IconName
  title: ReactNode
  children?: ReactNode
  actions?: NoticeAction[]
  /** Not announced: for a notice that stands beside something already said, or that is shown again on each visit. */
  quiet?: boolean
}) {
  const role = quiet ? undefined : tone === 'error' || tone === 'warn' ? 'alert' : 'status'
  return (
    <div className="al-notice" data-tone={tone} role={role}>
      <Icon name={icon ?? TONE_ICON[tone]} />
      <div className="al-notice-text">
        <b>{title}</b>
        {children ? <span>{children}</span> : null}
        {actions.length ? (
          <div className="al-notice-actions">
            {actions.map((a) => (
              <button
                key={a.label}
                type="button"
                className={`al-small${a.primary ? ' al-primary' : ''}${a.ghost ? ' al-ghost' : ''}`}
                onClick={a.onClick}
              >
                {a.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Copies through a selection, for a page the browser gives no clipboard (plain HTTP from another computer). Only
 * during the person's own click. */
function copyBySelection(text: string): boolean {
  const before = document.activeElement
  const field = Object.assign(document.createElement('textarea'), { value: text, readOnly: true })
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0'
  // Inside the open dialog, if there is one: the rest of the page is inert and cannot be selected.
  const host = before?.closest('dialog') ?? [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body
  host.append(field)
  field.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    if (before instanceof HTMLElement) before.focus({ preventScroll: true })
  }
}

/** Copies text; false when the browser lets the page copy in no way. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return copyBySelection(text)
  }
}

/** The whole seconds left until `at` (ms since the epoch), counting down while shown. */
export function SecondsUntil({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return <>{Math.max(0, Math.ceil((at - now) / 1000))}</>
}

