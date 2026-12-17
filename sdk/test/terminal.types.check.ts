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
  client.on('terminal.changed', (data) => {
    if (data.state.kind === 'exited') {
      const code: number | null = data.state.code
      const closed: boolean = data.state.closed
      void code, closed
    }
  })
  // @ts-expect-error: the end is folded into terminal.changed
  client.on('terminal.exit', () => {})
  // @ts-expect-error: no such topic
  client.on('terminal.gone', () => {})
  // @ts-expect-error: terminal.changed has no cols
  client.on('terminal.changed', (data) => data.cols)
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
