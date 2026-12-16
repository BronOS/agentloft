// About sixty lines of routing over `history`: the route is the address bar's path, read with `useRoute`.

import { useSyncExternalStore } from 'react'
import { parseRoute, routePath, type Route } from './session/routes.ts'

const listeners = new Set<() => void>()
let current: Route = parseRoute(typeof location === 'undefined' ? '/' : location.pathname)
let path = routePath(current)
type MainRoute = Extract<Route, { page: 'main' }>
/** The main window's last place (project and tab), so Settings can go back to it. */
let lastMain: MainRoute | null = current.page === 'main' ? current : null

function refresh(): void {
  const next = location.pathname
  if (next === path) return
  current = parseRoute(next)
  path = next
  if (current.page === 'main') lastMain = current
  for (const l of listeners) l()
}

if (typeof addEventListener === 'function') addEventListener('popstate', refresh)

export function navigate(route: Route, opts: { replace?: boolean } = {}): void {
  const to = routePath(route)
  if (to === location.pathname) return
  if (opts.replace) history.replaceState(null, '', to)
  else history.pushState(null, '', to)
  refresh()
}

/** Where the main window was last: Settings' "Back to" goes there. */
export function lastMainRoute(): MainRoute {
  return lastMain ?? { page: 'main' }
}

export function currentRoute(): Route {
  return current
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => current,
  )
}

/** Tests start from a known path. */
export function resetRouter(): void {
  current = parseRoute(location.pathname)
  path = location.pathname
  lastMain = current.page === 'main' ? current : null
}
