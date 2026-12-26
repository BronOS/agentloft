import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import type { Call } from '../main/actions.ts'
import { PAUSES, readFile, type FileAsk } from './bytes.ts'

const FILE = { id: 3, generation: 7 }
const refused = (reason: string) => new ProtocolError('failed', 'no', undefined, undefined, reason)
const bytes = (text: string) => new TextEncoder().encode(text)

const nth = <T>(list: T[], n: number) => list[Math.min(n, list.length - 1)]!
const broken = () => new Response(new ReadableStream({ start: (c) => c.error(new Error('cut')) }))

/** Reads the file against answers given in turn (the last one repeats): `files.read`'s, then each token's. */
async function read(answers: (FilesReadResult | Error)[], served: (() => Response | Promise<Response>)[] = [], ended = new AbortController(), ask?: FileAsk) {
  const calls: unknown[] = []
  const got: string[] = []
  const pauses: number[] = []
  const call = ((_m: string, params: unknown) => {
    const a = nth(answers, calls.length)
    calls.push(params)
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a)
  }) as Call
  const fetch = async (url: unknown) => {
    got.push(String(url))
    return nth(served, got.length - 1)()
  }
  const result = await readFile(FILE, { call, fetch: fetch as typeof globalThis.fetch, pause: async (ms) => void pauses.push(ms) }, ended.signal, ask)
  return { result, calls, got, pauses }
}

const text = (n: number, length: number, over: Partial<FilesReadResult> = {}): FilesReadResult => ({ size: length, revision: `r${n}`, text: { utf8: true, lineEnds: 'lf', bom: false }, bytes: { token: `tok${n}`, length, cut: false }, ...over }) as FilesReadResult

describe('reading a file', () => {
  it('takes the bytes by their token, as text', async () => {
    const r = await read([text(1, 5)], [() => new Response(bytes('hello'))])
    expect(r.result).toMatchObject({ kind: 'text', text: 'hello', is: { revision: 'r1' } })
    expect(r.calls).toEqual([{ file: 3, generation: 7, form: 'text' }])
    expect(r.got).toEqual(['/d/tok1'])
  })

  it('a body that breaks off, comes short or empty is asked for anew, with a new token', async () => {
    const r = await read([text(1, 5), text(2, 5), text(3, 5), text(4, 3)], [broken, () => new Response(bytes('he')), () => new Response(null, { status: 204 }), () => new Response(bytes('new'))])
    expect(r.result).toMatchObject({ kind: 'text', text: 'new' })
    expect(r.got).toEqual(['/d/tok1', '/d/tok2', '/d/tok3', '/d/tok4'])
    expect(r.pauses).toEqual([...PAUSES])
  })

  it('and not forever', async () => {
    const r = await read([text(1, 5)], [() => new Response(null, { status: 204 })])
    expect(r.result).toEqual({ kind: 'restless' })
    expect(r.calls).toHaveLength(PAUSES.length + 1)
    expect((await read([refused('stale')])).result).toEqual({ kind: 'restless' })
  })

  it('what is not text is only asked about', async () => {
    const is = { size: 9, revision: 'r', readOnly: 'notText' } as FilesReadResult
    const r = await read([refused('notText'), is])
    expect(r.result).toEqual({ kind: 'other', is })
    expect(r.calls[1]).toEqual({ file: 3, generation: 7 })
    expect(r.got).toEqual([])
  })

  it('bytes come as they are, and what it is without any', async () => {
    const raw = new Uint8Array([0xef, 0xbb, 0xbf, 0, 255])
    const b = await read([text(1, 5)], [() => new Response(raw)], undefined, 'bytes')
    expect(b.calls).toEqual([{ file: 3, generation: 7, form: 'bytes' }])
    expect(b.result.kind === 'bytes' && new Uint8Array(b.result.bytes)).toEqual(raw)
    const facts = await read([{ size: 9, revision: 'r' }], [], undefined, 'facts')
    expect([facts.result, facts.calls, facts.got]).toEqual([{ kind: 'facts', is: { size: 9, revision: 'r' } }, [{ file: 3, generation: 7 }], []])
  })

  it('a file that is gone, a pane that shows another file, and any other refusal', async () => {
    expect((await read([refused('notFound')])).result).toEqual({ kind: 'gone' })
    expect((await read([refused('changed')])).result).toEqual({ kind: 'stale' })
    const e = refused('denied')
    expect((await read([e])).result).toEqual({ kind: 'failed', error: e })
  })

  it('an old encoding still reads as letters, and the mark at the start is not shown', async () => {
    const old = text(1, 4, { text: { utf8: false, lineEnds: 'lf', bom: false } })
    expect((await read([old], [() => new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))])).result).toMatchObject({ text: 'café' })
    expect((await read([text(1, 4)], [() => new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))])).result).toMatchObject({ text: 'a' })
  })

  it('one nobody waits for any more stops', async () => {
    const ended = new AbortController()
    const r = await read([text(1, 5)], [() => (ended.abort(), new Response(null, { status: 204 }))], ended)
    expect(r.result).toEqual({ kind: 'stale' })
    expect(r.calls).toHaveLength(1)
  })

  it('one given up while the daemon answers still spends its token, and takes no body', async () => {
    const ended = new AbortController()
    const signals: AbortSignal[] = []
    let went = false
    const call = (() => (ended.abort(), Promise.resolve(text(1, 5)))) as unknown as Call
    const fetch = (async (_url: unknown, init: RequestInit) => {
      went = !init.signal!.aborted
      signals.push(init.signal!)
      return new Response(bytes('hello'))
    }) as typeof globalThis.fetch
    expect(await readFile(FILE, { call, fetch }, ended.signal)).toEqual({ kind: 'stale' })
    expect([went, signals.map((s) => s.aborted)]).toEqual([true, [true]])
  })

  it('one given up while its bytes come is cut off there', async () => {
    const ended = new AbortController()
    let cut = false
    const fetch = (async (_url: unknown, init: RequestInit) => {
      const body = new ReadableStream({
        start: (c) => init.signal!.addEventListener('abort', () => ((cut = true), c.error(new Error('cut')))),
      })
      setTimeout(() => ended.abort(), 0)
      return new Response(body)
    }) as typeof globalThis.fetch
    const call = (() => Promise.resolve(text(1, 5))) as unknown as Call
    expect(await readFile(FILE, { call, fetch }, ended.signal)).toEqual({ kind: 'stale' })
    expect(cut).toBe(true)
  })
})
