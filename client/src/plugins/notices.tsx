// What a plugin's backend shows in this client: its notices ("Reviewer: 3 files reviewed"), and the effects it asks
// for (`client.effect`): a link or a copy right after the person's press happens at once; without one it asks, with
// one click of the person's own ("Reviewer wants to open example.com" [Open] [Not now]). Guests get none of it.

import type { ClientEffectData, NoticeShowData } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore, type ReactNode } from 'react'
import { Icon } from '../ui/kit.tsx'
import { linkShown, runAct, systemEffects, type EffectDeps } from './effects.ts'
import type { Act } from './channel.ts'
import './plugins.css'

/** How long a notice stays: a plain one, a warning or an error (read slower). An ask stays until it is answered. */
export const NOTICE_MS = { info: 5000, warn: 8000, error: 10000 } as const

type Ask = { act: Act; answer: (yes: boolean) => void }
type Item = { id: number; plugin: string; text: string; level: NoticeShowData['level']; ask?: Ask }

/** One window's plugin notices: a small store the hook and the list read. */
export class PluginNotices {
  #items: Item[] = []
  #next = 1
  #listeners = new Set<() => void>()

  subscribe = (l: () => void) => {
    this.#listeners.add(l)
    return () => void this.#listeners.delete(l)
  }

  get = (): readonly Item[] => this.#items

  #set(items: Item[]) {
    this.#items = items
    for (const l of this.#listeners) l()
  }

  remove(id: number) {
    if (this.#items.some((x) => x.id === id)) this.#set(this.#items.filter((x) => x.id !== id))
  }

  /** A notice, dropped after its time. */
  show(plugin: string, text: string, level: NoticeShowData['level']) {
    const id = this.#next++
    this.#set([...this.#items, { id, plugin, text, level }])
    setTimeout(() => this.remove(id), NOTICE_MS[level])
  }

  /** Asks the person about an effect; resolves with their answer (Not now, or a newer ask in its place, is no). */
  ask(plugin: string, act: Act): Promise<boolean> {
    return new Promise((resolve) => {
      const id = this.#next++
      // One ask per plugin at a time: a newer one replaces it, and the older counts as no.
      for (const x of this.#items) if (x.plugin === plugin && x.ask) x.ask.answer(false)
      const answer = (yes: boolean) => {
        this.remove(id)
        resolve(yes)
      }
      this.#set([...this.#items.filter((x) => !(x.plugin === plugin && x.ask)), { id, plugin, text: '', level: 'info', ask: { act, answer } }])
    })
  }
}

/** Runs a backend's effect in this client. `names`: plugin names by id; `reveal`: shows a terminal of this window. */
export async function runEffect(
  e: ClientEffectData,
  names: ReadonlyMap<string, string>,
  notices: PluginNotices,
  reveal: (terminal: number) => void,
  deps: EffectDeps = systemEffects,
): Promise<void> {
  const name = names.get(e.plugin) ?? e.plugin
  const fx = e.effect
  if (fx.kind === 'open' || fx.kind === 'copy') {
    const act: Act = fx.kind === 'open' ? { kind: 'open', url: fx.url } : { kind: 'copy', text: fx.text }
    await runAct(act, e.click, (a) => notices.ask(name, a), deps)
    return
  }
  // A view to focus waits for the views' hosts; a terminal is shown in this window.
  if (fx.kind === 'reveal' && 'terminal' in fx.target) reveal(fx.target.terminal)
}

function words(plugin: string, act: Act): { title: ReactNode; text: ReactNode; yes: string } {
  if (act.kind === 'open') {
    return {
      title: (
        <>
          {`${plugin} wants to open `}
          <span className="host">{linkShown(act.url)}</span>
        </>
      ),
      text: (
        <>
          {'It asked without a click from you, so agentloft asks first. '}
          <span className="url">{act.url}</span>
        </>
      ),
      yes: 'Open',
    }
  }
  return { title: `${plugin} wants to copy something`, text: <span className="url">{act.text}</span>, yes: 'Copy' }
}

/** The window's plugin notices, over its toasts. */
export function PluginNoticeList({ notices }: { notices: PluginNotices }): ReactNode {
  const items = useSyncExternalStore(notices.subscribe, notices.get)
  if (items.length === 0) return null
  return (
    <output className="toasts pnotices" aria-live="polite">
      {items.map((n) => {
        if (n.ask) {
          const w = words(n.plugin, n.ask.act)
          const ask = n.ask
          return (
            <div key={n.id} className="al-toast pask">
              <Icon name={ask.act.kind === 'open' ? 'external' : 'info'} />
              <div className="b">
                <b>{w.title}</b>
                <span>{w.text}</span>
              </div>
              <button type="button" className="al-primary al-small" onClick={() => ask.answer(true)}>
                {w.yes}
              </button>
              <button type="button" className="al-ghost al-small" onClick={() => ask.answer(false)}>
                Not now
              </button>
            </div>
          )
        }
        return (
          <div key={n.id} className="al-toast" data-tone={n.level === 'error' ? 'error' : n.level === 'warn' ? 'warn' : undefined}>
            <Icon name={n.level === 'info' ? 'info' : 'warn'} />
            <span>{`${n.plugin}: ${n.text}`}</span>
            <button type="button" className="al-ghost al-small al-icon" aria-label="Dismiss" onClick={() => notices.remove(n.id)}>
              <Icon name="close" />
            </button>
          </div>
        )
      })}
    </output>
  )
}
