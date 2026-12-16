// What every screen reads: the session (to call the daemon), the model, and the look.

import { createContext, useContext } from 'react'
import type { Look } from './look.ts'
import type { Model } from './session/model.ts'
import type { Session } from './session/session.ts'

export interface AppContext {
  session: Session
  model: Model
  look: Look
  guest: boolean
}

export const App = createContext<AppContext | null>(null)

export function useApp(): AppContext {
  const app = useContext(App)
  if (!app) throw new Error('useApp outside the app')
  return app
}

/** A refusal or failure as a sentence for the person. */
export function why(e: unknown): string {
  if (e instanceof Error) return e.message.replace(/^\w+: /, '')
  return String(e)
}
