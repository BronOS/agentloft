// A page of the Browser in words and marks: what its tab says, what its address is.

import type { PageInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { IconName } from '../ui/icons.ts'

/** The pages a window knows, by id. */
export type Pages = ReadonlyMap<number, PageInfo>

/** What an address is: nothing yet, a file, a server on this computer, or a web site. */
export function addressKind(address: string): 'blank' | 'file' | 'server' | 'site' {
  if (!address) return 'blank'
  if (!/^https?:\/\//.test(address)) return 'file'
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/.test(address) ? 'server' : 'site'
}

export const ADDRESS_ICON: Record<ReturnType<typeof addressKind>, IconName> = { blank: 'search', file: 'file', server: 'server', site: 'globe' }

/** A page's name: its title, else its file's name or its host. */
export function pageName(p: PageInfo | undefined, id: number): string {
  if (!p) return `Page ${id}`
  if (p.title) return p.title
  if (!p.address) return 'Browser'
  if (addressKind(p.address) === 'file') return p.address.split('/').at(-1) || p.address
  try {
    return new URL(p.address).host
  } catch {
    return p.address
  }
}

/** A daemon's reason as a heading and what to do about it. */
export function refusal(reason: string, address: string): { title: string; text: string } {
  if (reason.startsWith('Nothing answers')) {
    const at = reason.indexOf('. ')
    return at < 0 ? { title: reason, text: '' } : { title: reason.slice(0, at), text: `${reason.slice(at + 2)} The page loads by itself once it answers.` }
  }
  return { title: `Not shown: ${address || 'this page'}`, text: reason }
}

/** Where back and forward go in a browser, which cannot see a click inside a page: the addresses opened from the
 * address field or by an agent, in this window. */
export interface Trail {
  loads: number
  list: readonly string[]
  at: number
}

/** The trail after the page's load `loads` of `address`: a new address drops what was ahead. */
export function follow(t: Trail, loads: number, address: string): Trail {
  if (loads === t.loads) return t
  if (t.list[t.at] === address) return { ...t, loads }
  return { loads, list: [...t.list.slice(0, t.at + 1), address].slice(-50), at: Math.min(t.at + 1, 49) }
}
