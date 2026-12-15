// Compile-time checks only (run by `npm run typecheck`, never executed): events and frames are typed.
import type { Client, Frame } from '../src/client.ts'

export function typed(client: Client): void {
  const id: number = client.connection
  void id
  client.on('terminal.size', (data, seq) => {
    const owner: number | null = data.owner
    const cols: number = data.cols
    const n: number = seq
    void owner, cols, n
  })
  client.on('terminal.exit', (data) => {
    const code: number | null = data.code
    void code
  })
  // @ts-expect-error: no such topic
  client.on('terminal.gone', () => {})
  // @ts-expect-error: terminal.exit has no cols
  client.on('terminal.exit', (data) => data.cols)
  client.onFrame((frame: Frame) => {
    if (frame.kind === 'snapshot') {
      const size: number = frame.cols + frame.rows
      void size
    }
    // @ts-expect-error: an output frame has no size
    void frame.cols
  })
  void client.closed.then(({ code, reason }) => [code, reason])
}
