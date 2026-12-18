// Blobs from a page: read under the page's own ticket, and uploaded by a plain POST (no headers, the type in the query),
// which is a CORS-simple request from the page's opaque origin, so nothing asks first.

import { AgentloftError } from '../../src/plugin/errors.ts'
import type { BlobRef } from '../../src/plugin/handles.ts'
import { toError } from './errors.ts'
import type { BlobPutOptions } from './types.ts'

export type Fetch = (url: string, init: { method: string; body: ArrayBuffer }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

export const MAX_BLOB = 64 * 1024 * 1024

export function blobUrl(base: string, ref: BlobRef): string {
  return `${base}/${encodeURIComponent(ref.id)}`
}

export async function putBlob(fetch: Fetch, base: string, data: Blob | ArrayBuffer | Uint8Array, options: BlobPutOptions): Promise<BlobRef> {
  if (typeof options?.type !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(options.type)) {
    throw new AgentloftError('badParams', 'blobs.put: type must be a media type such as image/png')
  }
  const body =
    data instanceof ArrayBuffer
      ? data
      : data instanceof Uint8Array
        ? (data.slice().buffer as ArrayBuffer)
        : await data.arrayBuffer()
  if (body.byteLength > MAX_BLOB) {
    throw new AgentloftError('limited', `blobs.put: ${body.byteLength} bytes; at most ${MAX_BLOB}`, { reason: 'tooBig' })
  }
  const r = await fetch(`${base}?type=${encodeURIComponent(options.type)}`, { method: 'POST', body })
  const answer = (await r.json().catch(() => null)) as (BlobRef & { error?: never }) | { error: { code: string; message: string } } | null
  if (answer !== null && 'error' in answer && answer.error !== undefined) throw toError(answer.error)
  if (!r.ok || answer === null) throw new AgentloftError('failed', `blobs.put: the upload failed (${r.status})`)
  return answer as BlobRef
}
