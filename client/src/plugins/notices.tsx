// What a plugin's backend shows in this client: its notices ("Reviewer: 3 files reviewed"), and the effects it asks
// for (`client.effect`): a link or a copy right after the person's press happens at once; without one it asks, with
// one click of the person's own ("Reviewer wants to open example.com" [Open] [Not now]). Guests get none of it.

import { bridge } from '@agentloft/sdk/bridge.ts'
import type { ClientEffectData, Effect, NoticeShowData, RevealTarget } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore, type ReactNode } from 'react'
import { plain, why } from '../context.ts'
import { ownOf } from '../files/names.ts'
import { REVEAL, reveal as revealFile } from '../files/system.ts'
import { Icon } from '../ui/kit.tsx'
import { linkShown, runAct, systemEffects, type EffectDeps } from './effects.ts'
import type { EffectAct } from './channel.ts'
import { acts } from './gesture.ts'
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

/** What a plugin asks to do without a click: an effect on the system, showing one of this window's places, or a file. */
type Asked = EffectAct | { kind: 'show'; what: string } | FileEffect
type Ask = { act: Asked; answer: (yes: boolean) => void }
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
  ask(plugin: string, act: Asked): Promise<boolean> {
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
  const fx = e.effect
  // Another plugin had the click and did nothing with it: it is used up all the same, and the next press is a new act.
  if (fx.kind === 'nothing') return acts.came()
  if (fx.kind === 'open' || fx.kind === 'copy') {
    const act: EffectAct = fx.kind === 'open' ? { kind: 'open', url: fx.url } : { kind: 'copy', text: fx.text }
    await runAct(act, e.click, (a) => notices.ask(name, a), deps)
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
    if (e.click || (await notices.ask(name, fx))) await files(fx, e.plugin, pressed).catch((x: unknown) => notices.show(name, why(x), 'error'))
    if (e.click && bridge) acts.came()
    return
  }
  // The act was another page's, and is used up: the one that comes to the front does not get it too, and the person's next
  // press is a new act. So it is where this window has nothing to show: the daemon counts it as used all the same.
  if (e.handed) acts.came()
  const target: RevealTarget = fx.kind === 'focus' ? { placement: fx.placement } : fx.target
  const what = reveal.name(target)
  if (what === null) return
  if (e.click || (await notices.ask(name, { kind: 'show', what }))) reveal.show(target, fx.kind === 'focus' || 'placement' in target, e.click)
}

const ICONS = { open: 'external', copy: 'info', show: 'eye', openFile: 'file', openFileWith: 'file', revealFile: 'file', downloadFile: 'download', showFileTypes: 'gear' } as const

function words(plugin: string, act: Asked): { title: ReactNode; text: ReactNode; yes: string } {
  if (act.kind === 'show') return { title: `${plugin} wants to show ${act.what}`, text: 'It asked without a click from you, so agentloft asks first.', yes: 'Show' }
  if (act.kind === 'showFileTypes') {
    return { title: `${plugin} wants to show Settings › Files`, text: 'It asked without a click from you, so agentloft asks first.', yes: 'Show' }
  }
  if (act.kind === 'openFile' || act.kind === 'openFileWith' || act.kind === 'revealFile' || act.kind === 'downloadFile') {
    // Where the file already is, a download shows it.
    const does = act.kind === 'revealFile' || (act.kind === 'downloadFile' && revealFile && !ownOf(act.path)) ? 'show a file’s place' : act.kind === 'downloadFile' ? 'download' : 'open a file'
    return {
      title: `${plugin} wants to ${does === 'download' ? 'give you a download' : does}`,
      text: (
        <>
          {'It asked without a click from you, so agentloft asks first. '}
          {ownOf(act.path) ? 'The file is one it keeps itself.' : <span className="url">{plain(act.path, 400)}</span>}
        </>
      ),
      yes: act.kind === 'openFile' ? 'Open' : act.kind === 'openFileWith' ? 'Open with…' : does === 'download' ? 'Download' : REVEAL,
    }
  }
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
              <Icon name={ICONS[ask.act.kind]} />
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
