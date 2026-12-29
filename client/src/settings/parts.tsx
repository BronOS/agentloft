// The pieces every settings page is made of: a page head, a group of rows, a row, a switch.

import type { SettingChange } from '@agentloft/sdk/protocol.gen.ts'
import { createContext, useContext, type InputHTMLAttributes, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { toast } from '../ui/toast.tsx'

/** Whose settings a page holds, said beside its title: "daemon on studio", "this browser". */
export const Whose = createContext<string | null>(null)

/** `card` and `about`: a plugin's page's picture, before its name, and what it is for, under it. */
export function Head({ title, sub, right, card, about }: { title: string; sub?: string; right?: ReactNode; card?: ReactNode; about?: string | undefined }) {
  const whose = useContext(Whose)
  return (
    <div className={card ? 'phead carded' : 'phead'}>
      {card}
      <div>
        <div className="ttl">
          <h1>{title}</h1>
          {whose ? <span className="of">{whose}</span> : null}
        </div>
        {sub ? <div className="sub">{sub}</div> : null}
        {about ? <p className="about">{about}</p> : null}
      </div>
      {right ? <div className="right">{right}</div> : null}
    </div>
  )
}

export function Group({ title, desc, action, children }: { title: string; desc?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="al-set-group" aria-label={title}>
      <div className="al-set-head">
        <div>
          <h2>{title}</h2>
          {desc ? <p>{desc}</p> : null}
        </div>
        {action}
      </div>
      <div className="al-set-card">{children}</div>
    </section>
  )
}

export function Row({ id, label, help, children }: { id?: string; label: ReactNode; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="al-set-row">
      <div className="al-set-text">
        {id ? <label htmlFor={id}>{label}</label> : <span className="al-set-label">{label}</span>}
        {help ? <small>{help}</small> : null}
      </div>
      <div className="al-set-control">{children}</div>
    </div>
  )
}

export function Switch(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'role'>) {
  return <input type="checkbox" role="switch" aria-checked={props.checked ?? false} {...{ switch: '' }} {...props} />
}

/** Sends one setting; the change comes back as `settings.changed` to every client. */
export function useSet(): (change: SettingChange) => void {
  const { session } = useApp()
  return (change) => void session.call('settings.set', change).catch((e: unknown) => toast(`Not saved: ${why(e)}`, { error: true }))
}
