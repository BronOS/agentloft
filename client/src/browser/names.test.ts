import { describe, expect, it } from 'vitest'
import type { PageInfo } from '@agentloft/sdk/protocol.gen.ts'
import { addressKind, follow, pageName, refusal } from './names.ts'

const page = (address: string, title = ''): PageInfo => ({ id: 1, project: 'p', address, title, state: { kind: 'loaded' }, openedBy: null, loads: 1 }) as unknown as PageInfo

describe('a page in words', () => {
  it('is named by its title, else its file or host', () => {
    expect(pageName(page('mock/a.html', 'A'), 1)).toBe('A')
    expect(pageName(page('mock/a.html'), 1)).toBe('a.html')
    expect(pageName(page('https://docs.example.com/x'), 1)).toBe('docs.example.com')
    expect(pageName(page('http://localhost:5173/x'), 1)).toBe('localhost:5173')
    expect(pageName(page(''), 1)).toBe('Browser')
    expect(pageName(undefined, 4)).toBe('Page 4')
  })
  it('knows a server here from a site that only looks like one', () => {
    expect(addressKind('http://localhost:5173/')).toBe('server')
    expect(addressKind('http://127.0.0.1/')).toBe('server')
    expect(addressKind('https://localhost.example.com/')).toBe('site')
    expect(addressKind('/tmp/a.html')).toBe('file')
  })
  it('says what to do about a refusal', () => {
    expect(refusal('Nothing answers at localhost:1. It may be starting.', '')).toEqual({ title: 'Nothing answers at localhost:1', text: 'It may be starting. The page loads by itself once it answers.' })
    expect(refusal('Because.', '.env')).toEqual({ title: 'Not shown: .env', text: 'Because.' })
  })
  it('goes back and forward over what was opened', () => {
    let t = follow({ loads: 1, list: ['a'], at: 0 }, 2, 'b')
    expect(t).toEqual({ loads: 2, list: ['a', 'b'], at: 1 })
    expect(follow(t, 3, 'b').list).toEqual(['a', 'b'])
    t = follow({ ...t, at: 0 }, 3, 'a')
    expect(t).toEqual({ loads: 3, list: ['a', 'b'], at: 0 })
    expect(follow(t, 4, 'c').list).toEqual(['a', 'c'])
  })
})
