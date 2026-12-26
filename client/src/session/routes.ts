// The client's routes. The role is in the route: `/guest` and below are the guest's and read only the guest's key;
// every other app route is the owner's. `/open` and `/join` redeem a link's secret, which travels in the fragment.

import { readCredential, type KeyStore, type Role } from './store.ts'

export type Route =
  | { page: 'open' }
  | { page: 'join' }
  /** `terminal`, `view` (a plugin view's placement), `web` (a page of the Browser), `room` or `file`: the tab on show. */
  | { page: 'main'; project?: string; terminal?: number; view?: number; web?: number; room?: number; file?: number }
  /** `sub`: a page inside a section: `plugins/discover`, or the plugin a `plugin/<id>` page shows. */
  | { page: 'settings'; section?: string; sub?: string }
  | { page: 'guest'; terminal?: number; view?: number; web?: number; file?: number }

const ID = /^[1-9][0-9]{0,9}$/

function idOf(s: string | undefined): number | undefined {
  if (s === undefined || !ID.test(s)) return undefined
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
      const n = idOf(rest[1])
      if (n === undefined) return { page: 'guest' }
      return rest[0] === 't' ? { page: 'guest', terminal: n } : rest[0] === 'v' ? { page: 'guest', view: n } : rest[0] === 'w' ? { page: 'guest', web: n } : rest[0] === 'f' ? { page: 'guest', file: n } : { page: 'guest' }
    }
    case 'p': {
      const [project, t, id] = rest
      if (!project) return { page: 'main' }
      const n = idOf(id)
      if (n === undefined) return { page: 'main', project }
      return t === 't' ? { page: 'main', project, terminal: n } : t === 'v' ? { page: 'main', project, view: n } : t === 'w' ? { page: 'main', project, web: n } : t === 'r' ? { page: 'main', project, room: n } : t === 'f' ? { page: 'main', project, file: n } : { page: 'main', project }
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
      return route.terminal !== undefined ? `/guest/t/${route.terminal}` : route.view !== undefined ? `/guest/v/${route.view}` : route.web !== undefined ? `/guest/w/${route.web}` : route.file !== undefined ? `/guest/f/${route.file}` : '/guest'
    case 'main': {
      if (!route.project) return '/'
      const p = `/p/${encodeURIComponent(route.project)}`
      return route.terminal !== undefined ? `${p}/t/${route.terminal}` : route.view !== undefined ? `${p}/v/${route.view}` : route.web !== undefined ? `${p}/w/${route.web}` : route.room !== undefined ? `${p}/r/${route.room}` : route.file !== undefined ? `${p}/f/${route.file}` : p
    }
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
