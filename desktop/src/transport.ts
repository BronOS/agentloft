// What the page needs from whatever owns the terminal: the daemon (through the sdk client) or the local echo stub.
// Both deliver output and snapshots as frames, in order, synchronously from the socket's message handler.

export type Frame =
  | { kind: 'output'; chunk: number; bytes: Uint8Array }
  | { kind: 'snapshot'; chunk: number; cols: number; rows: number; bytes: Uint8Array }

export type Size = { cols: number; rows: number; owner: number | null }

export interface Transport {
  /** This connection's id, to tell whether it owns the size. */
  readonly connection: number
  /** A short label for the status bar and the samples file. */
  readonly label: string
  /** Attaches to the stored terminal, or opens one when there is none or attach is refused. */
  start(viewport: { cols: number; rows: number }): Promise<{ terminal: number; size: Size }>
  input(data: string): void
  viewport(cols: number, rows: number): void
  fit(): Promise<{ cols: number; rows: number }>
  onFrame(handler: (frame: Frame) => void): void
  onSize(handler: (size: Size) => void): void
  onExit(handler: (code: number | null) => void): void
  /** Called with a message while the terminal cannot be shown, and with null once it can (optional). */
  onTrouble?(handler: (message: string | null) => void): void
  /** Settles when the connection is gone. */
  readonly closed: Promise<void>
}
