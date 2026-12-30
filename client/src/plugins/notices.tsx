// What a plugin's backend shows in this client: its notices ("Reviewer: 3 files reviewed"), and the effects it asks
// for (`client.effect`): a link or a copy right after the person's press happens at once; without one it asks, with
// one click of the person's own ("Reviewer wants to open example.com" [Open] [Not now]). Guests get none of it.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { ClientEffectData, Effect, NoticeShowData, RevealTarget } from '@agentloft/sdk/protocol.gen.ts'
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from 'react'
import { why } from '../context.ts'
import { Icon } from '../ui/kit.tsx'
import { runAct, systemEffects, type EffectDeps } from './effects.ts'
import type { EffectAct } from './channel.ts'
import { acts } from './gesture.ts'
import type { AskCardProps } from './AskCard.tsx'
import './plugins.css'

/** How long a notice stays: a plain one, a warning or an error (read slower). An ask stays until it is answered. */
export const NOTICE_MS = { info: 5000, warn: 8000, error: 10000 } as const

/** Whether a plugin's notice shows in a window of `project`: one the daemon sent for a project, only in its windows;
 * one for no project, in every window. */
export function noticeHere(d: NoticeShowData, project: string | null): boolean {
  return d.project === undefined || d.project === project
}

/** An effect on a file of a project, or on what opens which file. */
type FileEffect = Extract<Effect, { kind: 'openFile' | 'openFileWith' | 'revealFile' | 'downloadFile' | 'showFileTypes' }>

/** What a plugin asks to do without a click: an effect on the system, showing one of this window's places, or a file. A link that
 * its page follows: maybe with one, which this window cannot tell. */
export type Asked = EffectAct | { kind: 'show'; what: string } | FileEffect | { kind: 'follow'; path: string; web: boolean }
type Ask = { act: Asked; answer: (yes: boolean) => void }
/** `of`: the id of the plugin that asks. Two may have one name. */
type Item = { id: number; plugin: string; text: string; level: NoticeShowData['level']; of?: string; ask?: Ask }
/** A plugin that asks: its id, and its name for the person. */
export type By = readonly [id: string, name: string]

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

  /** Asks the person about an effect; resolves with their answer (Not now, or the end of `signal`, is no). One question of a plugin
   * is on show at a time, and never becomes another one: they may be about to press its Open. The newest waits for its answer, and
   * is a no for one that waited before it. */
  ask([of, plugin]: By, act: Asked, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const id = this.#next++
      this.#items.filter((x) => x.of === of)[1]?.ask!.answer(false)
      const answer = (yes: boolean) => {
        this.remove(id)
        resolve(yes)
      }
      signal?.addEventListener('abort', () => answer(false))
      this.#set([...this.#items, { id, plugin, text: '', level: 'info', of, ask: { act, answer } }])
    })
  }
}

/** Where a reveal or a focus goes: shows a terminal or a view of this window (`focus`: with the keys, as a plugin's
 * own view always is; `click`: at once for the person's click, when the daemon also brings an overlay up from under
 * others), and names it for the ask; null when it is not this window's to show. */
export interface Reveal {
  name(target: RevealTarget): string | null
  show(target: RevealTarget, focus: boolean, click: boolean): void
}

/** What this window does with a file for a plugin's page. It asks the daemon about it as the person, and says why when it
 * fails: the plugin does not hear. `pressed`: when the person acted in the page, if that is what this came of. */
export type FileEffects = (fx: FileEffect, plugin: string, pressed?: number) => Promise<void>

/** Runs a backend's effect in this client. `names`: plugin names by id. A reveal or a focus right after the person's
 * click happens at once; without one it asks first, as a link does. */
export async function runEffect(
  e: ClientEffectData,
  names: ReadonlyMap<string, string>,
  notices: PluginNotices,
  reveal: Reveal,
  files: FileEffects,
  deps: EffectDeps = systemEffects,
): Promise<void> {
  const name = names.get(e.plugin) ?? e.plugin
  const by: By = [e.plugin, name]
  const fx = e.effect
  // Another plugin had the click and did nothing with it: it is used up all the same, and the next press is a new act.
  if (fx.kind === 'nothing') return acts.came()
  if (fx.kind === 'open' || fx.kind === 'copy') {
    const act: EffectAct = fx.kind === 'open' ? { kind: 'open', url: fx.url } : { kind: 'copy', text: fx.text }
    await runAct(act, e.click, (a) => notices.ask(by, a), deps)
    // After it: the browser opens the page for the person's act, wherever they pressed. An act that opened a link goes to no
    // other plugin, so the next press must be another.
    if (e.click && fx.kind === 'open') acts.came()
    return
  }
  if (fx.kind !== 'focus' && fx.kind !== 'reveal') {
    const pressed = e.click ? acts.at : undefined
    // At once, so that the person's next click is their next act. Only the doors the desktop app has for files on this
    // computer ask the browser for this one first.
    if (e.click && !bridge) acts.came()
    if (e.click || (await notices.ask(by, fx))) await files(fx, e.plugin, pressed).catch((x: unknown) => notices.show(name, why(x), 'error'))
    if (e.click && bridge) acts.came()
    return
  }
  // The act was another page's, and is used up: the one that comes to the front does not get it too, and the person's next
  // press is a new act. So it is where this window has nothing to show: the daemon counts it as used all the same.
  if (e.handed) acts.came()
  const target: RevealTarget = fx.kind === 'focus' ? { placement: fx.placement } : fx.target
  const what = reveal.name(target)
  if (what === null) return
  if (e.click || (await notices.ask(by, { kind: 'show', what }))) reveal.show(target, fx.kind === 'focus' || 'placement' in target, e.click)
}

/** What a question shows: a file of its own, fetched at the first one. */
const AskCard = lazy(() => import('./AskCard.tsx').catch(() => ({ default: NoCard })))

function NoCard({ plugin, answer }: AskCardProps): ReactNode {
  return (
    <div className="al-toast" data-tone="error">
      <Icon name="warn" />
      <span>{`${plugin} asked for something, and the question could not be loaded. Reload the page.`}</span>
      <button type="button" className="al-ghost al-small" onClick={() => answer(false)}>
        Not now
      </button>
    </div>
  )
}

/** The window's plugin notices, over its toasts. */
export function PluginNoticeList({ notices }: { notices: PluginNotices }): ReactNode {
  const items = useSyncExternalStore(notices.subscribe, notices.get)
  if (items.length === 0) return null
  return (
    <output className="toasts pnotices" aria-live="polite">
      {items.map((n) => {
        if (n.ask) {
          return items.find((x) => x.of === n.of) !== n ? null : (
            <Suspense key={n.id}>
              <AskCard plugin={n.plugin} {...n.ask} />
            </Suspense>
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
