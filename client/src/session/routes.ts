// The client's routes. The role is in the route: `/guest` and below are the guest's and read only the guest's key;
// every other app route is the owner's. `/open` and `/join` redeem a link's secret, which travels in the fragment.

import { readCredential, type KeyStore, type Role } from './store.ts'

export type Route =
  | { page: 'open' }
  | { page: 'join' }
  | { page: 'main'; project?: string; terminal?: number }
  /** `sub`: a page inside a section: `plugins/discover`, or the plugin a `plugin/<id>` page shows. */
  | { page: 'settings'; section?: string; sub?: string }
  | { page: 'guest'; terminal?: number }

const TERMINAL = /^[1-9][0-9]{0,9}$/

function terminalId(s: string | undefined): number | undefined {
  if (s === undefined || !TERMINAL.test(s)) return undefined
  const n = Number(s)
  return n <= 0xffff_ffff ? n : undefined
}

export function parseRoute(pathname: string): Route {
  const parts = pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p))
  const [first, ...rest] = parts
  switch (first) {
    case undefined:
      return { page: 'main' }
    case 'open':
      return { page: 'open' }
    case 'join':
      return { page: 'join' }
    case 'settings':
      if (!rest[0]) return { page: 'settings' }
      return rest[1] ? { page: 'settings', section: rest[0], sub: rest[1] } : { page: 'settings', section: rest[0] }
    case 'guest': {
      const terminal = rest[0] === 't' ? terminalId(rest[1]) : undefined
      return terminal === undefined ? { page: 'guest' } : { page: 'guest', terminal }
    }
    case 'p': {
      const [project, t, id] = rest
      if (!project) return { page: 'main' }
      const terminal = t === 't' ? terminalId(id) : undefined
      return terminal === undefined ? { page: 'main', project } : { page: 'main', project, terminal }
    }
    default:
      return { page: 'main' }
  }
}

export function routePath(route: Route): string {
  switch (route.page) {
    case 'open':
      return '/open'
    case 'join':
      return '/join'
    case 'settings':
      if (!route.section) return '/settings'
      return route.sub
        ? `/settings/${encodeURIComponent(route.section)}/${encodeURIComponent(route.sub)}`
        : `/settings/${encodeURIComponent(route.section)}`
    case 'guest':
      return route.terminal === undefined ? '/guest' : `/guest/t/${route.terminal}`
    case 'main':
      if (!route.project) return '/'
      return route.terminal === undefined
        ? `/p/${encodeURIComponent(route.project)}`
        : `/p/${encodeURIComponent(route.project)}/t/${route.terminal}`
  }
}

/** The role whose key a route reads; none for the pages that redeem a link. */
export function roleOf(route: Route): Role | null {
  if (route.page === 'open' || route.page === 'join') return null
  return route.page === 'guest' ? 'guest' : 'owner'
}

/** Where a page load really starts: `/` in a browser that holds only a guest's key is the guest view. */
export function startRoute(pathname: string, storage: KeyStore): Route {
  const route = parseRoute(pathname)
  if (pathname === '/' && readCredential('owner', storage) === null && readCredential('guest', storage) !== null) {
    return { page: 'guest' }
  }
  return route
}
