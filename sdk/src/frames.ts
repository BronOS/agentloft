// Binary frames: terminal bytes, daemon to client only. The layout mirrors protocol/src/frames.rs:
// a 9-byte header (kind u8: 0 output, 1 snapshot; terminal id u32 big-endian; chunk number u32 big-endian), then
// the payload. A snapshot's payload starts with cols and rows (u16 big-endian each), then the bytes that redraw the
// terminal. To draw a snapshot: reset the terminal, resize it to cols x rows, write the bytes. Output chunks follow,
// numbered from the snapshot's chunk + 1, wrapping at 2^32; a gap means bytes were missed: attach again.
//
// Browser-safe: no node: imports, no Buffer.

export const HEADER_LEN = 9
export const SNAPSHOT_SIZE_LEN = 4

export type OutputFrame = { kind: 'output'; terminal: number; chunk: number; bytes: Uint8Array }
export type SnapshotFrame = {
  kind: 'snapshot'
  terminal: number
  chunk: number
  cols: number
  rows: number
  bytes: Uint8Array
}
export type Frame = OutputFrame | SnapshotFrame

/** A binary message that is not a frame this protocol knows. */
export class FrameError extends Error {}

/** Decodes one frame. The bytes are a view into `data`, not a copy. */
export function decodeFrame(data: ArrayBuffer | Uint8Array): Frame {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (buf.length < HEADER_LEN) throw new FrameError(`a frame of ${buf.length} bytes is shorter than its header`)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const kind = view.getUint8(0)
  const terminal = view.getUint32(1)
  const chunk = view.getUint32(5)
  if (kind === 0) return { kind: 'output', terminal, chunk, bytes: buf.subarray(HEADER_LEN) }
  if (kind === 1) {
    if (buf.length < HEADER_LEN + SNAPSHOT_SIZE_LEN) {
      throw new FrameError(`a snapshot of ${buf.length} bytes is shorter than its header`)
    }
    const cols = view.getUint16(9)
    const rows = view.getUint16(11)
    return { kind: 'snapshot', terminal, chunk, cols, rows, bytes: buf.subarray(HEADER_LEN + SNAPSHOT_SIZE_LEN) }
  }
  throw new FrameError(`unknown frame kind ${kind}`)
}

/** The chunk number that follows `chunk` (they wrap at 2^32). */
export function nextChunk(chunk: number): number {
  return (chunk + 1) >>> 0
}
