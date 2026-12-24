// This client's own settings: its look and its keys. A browser keeps them in its storage, each window following the
// others; in the desktop app the app keeps them for all its windows, whichever daemon each is on, and the storage is
// only what the next load starts from while the app answers.

import { appWindow, type AppWindow } from '@agentloft/sdk/bridge.ts'
import { fromDaemon, merge, type ClientSettings } from '@agentloft/sdk/client-settings.ts'
import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import { useSyncExternalStore } from 'react'
import { where } from './keys.ts'
import { storedLook } from './look.ts'

const KEY = 'agentloft.client'

type AppStore = Required<Pick<AppWindow, 'clientSettings' | 'setClientSettings' | 'onClientSettings'>>
/** The app's keeping, when this is the app and it knows how. */
const app = appWindow && appWindow.clientSettings && appWindow.setClientSettings && appWindow.onClientSettings ? (appWindow as AppStore) : null

function read(): ClientSettings | null {
  try {
    const text = localStorage.getItem(KEY)
    return text === null ? null : merge(null, JSON.parse(text), where().mac)
  } catch {
    return null
  }
}

function lastLook(): unknown {
  try {
    return storedLook(localStorage)
  } catch {
    return null
  }
}

let kept: ClientSettings | null = read()
/** Drawn while none are kept: the look this browser last showed, and the defaults. */
let shown: ClientSettings = kept ?? merge(null, lastLook(), where().mac)
/** Whether the keeper has answered: until then nothing is made up in its place. */
let known = app === null
const listeners = new Set<() => void>()

function take(next: ClientSettings | null): void {
  kept = next
  if (next) shown = next
  for (const l of listeners) l()
}

function store(next: ClientSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // A browser that refuses storage keeps them for this page.
  }
}

if (app) {
  app.onClientSettings((s) => {
    known = true
    const next = merge(null, s, where().mac)
    store(next)
    take(next)
  })
  app.clientSettings().then(
    (s) => {
      known = true
      const next = s && merge(null, s, where().mac)
      if (next) store(next)
      take(next)
    },
    () => (known = true),
  )
} else if (typeof addEventListener === 'function') {
  addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) take(read())
  })
}

export function own(): ClientSettings {
  return shown
}

export function setOwn(change: Partial<ClientSettings>): void {
  const next = merge(shown, change, where().mac)
  store(next)
  take(next)
  void app?.setClientSettings(change).catch(() => {})
}

/** A client with none of its own starts with the ones its daemon has. */
export function seedOwn(daemon: Settings): void {
  if (known && kept === null) setOwn(fromDaemon(daemon, where().mac))
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function useOwn(): ClientSettings {
  return useSyncExternalStore(subscribe, own)
}

/** Whether they are still to be started: none kept, and the keeper has said so. */
export function useUnseeded(): boolean {
  return useSyncExternalStore(subscribe, () => known && kept === null)
}
