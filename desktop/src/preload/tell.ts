// Something main must hear once, sent again until it answers: it refuses every call while it has no daemon.

/** Calls `send` until it is answered; the function stops that. */
export function untilHeard(send: () => Promise<unknown>, everyMs = 1000): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const again = () =>
    void send().catch(() => {
      if (!stopped) timer = setTimeout(again, everyMs)
    })
  again()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
